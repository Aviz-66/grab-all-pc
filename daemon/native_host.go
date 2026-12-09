package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const nativeMessagingHostName = "com.graball.launcher"

var nativeHostRegMu sync.Mutex

type nativeHostManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

type nativeHostRequest struct {
	Action string `json:"action"`
	Show   bool   `json:"show"`
}

type nativeHostResponse struct {
	OK       bool   `json:"ok"`
	Launched bool   `json:"launched,omitempty"`
	Running  bool   `json:"running,omitempty"`
	Error    string `json:"error,omitempty"`
}

// isValidChromeExtensionID checks whether id is a valid 32-character Chromium extension ID ([a-p]{32}).
func isValidChromeExtensionID(id string) bool {
	id = strings.ToLower(strings.TrimSpace(id))
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		if id[i] < 'a' || id[i] > 'p' {
			return false
		}
	}
	return true
}

// extractExtensionIDFromRequest extracts a valid Chromium extension ID from X-GrabAll-Ext or Origin.
func extractExtensionIDFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if extHdr := strings.ToLower(strings.TrimSpace(r.Header.Get("X-GrabAll-Ext"))); isValidChromeExtensionID(extHdr) {
		return extHdr
	}
	origin := strings.ToLower(strings.TrimSpace(r.Header.Get("Origin")))
	if strings.HasPrefix(origin, "chrome-extension://") {
		rest := strings.TrimPrefix(origin, "chrome-extension://")
		rest = strings.TrimSuffix(rest, "/")
		if idx := strings.IndexByte(rest, '/'); idx >= 0 {
			rest = rest[:idx]
		}
		if isValidChromeExtensionID(rest) {
			return rest
		}
	}
	return ""
}

// isNativeMessagingInvocation returns true when Chrome/Edge/Brave launches graball.exe
// as a Native Messaging host (passing chrome-extension://<id>/ or --native-host).
func isNativeMessagingInvocation(args []string) bool {
	for _, a := range args {
		low := strings.ToLower(strings.TrimSpace(a))
		if low == "--native-host" || strings.HasPrefix(low, "chrome-extension://") {
			return true
		}
	}
	return false
}

// parseProtocolLaunchArgs extracts any graball:// URI argument (such as graball://start or
// graball://show) before Go's flag.Parse() runs.
func parseProtocolLaunchArgs(args []string) (isProtocol bool, showWindow bool, cleaned []string) {
	cleaned = make([]string, 0, len(args))
	for _, a := range args {
		trimmed := strings.TrimSpace(a)
		low := strings.ToLower(trimmed)
		if strings.HasPrefix(low, "graball://") {
			isProtocol = true
			action := strings.Trim(strings.TrimPrefix(low, "graball://"), "/")
			if action == "show" || action == "open" {
				showWindow = true
			}
			continue
		}
		cleaned = append(cleaned, a)
	}
	return isProtocol, showWindow, cleaned
}

// writeNativeHostManifestFile creates or updates the Chrome/Brave/Edge Native Messaging host
// manifest JSON, merging new Chromium extension IDs with any previously registered origins.
// Returns (written, error). If no valid origins exist yet, returns (false, nil).
func writeNativeHostManifestFile(manifestPath, exePath string, newExtIDs ...string) (bool, error) {
	nativeHostRegMu.Lock()
	defer nativeHostRegMu.Unlock()

	exePath = strings.TrimSpace(exePath)
	if manifestPath == "" || exePath == "" {
		return false, nil
	}

	originSet := make(map[string]struct{})
	if existingRaw, err := os.ReadFile(manifestPath); err == nil {
		var prev nativeHostManifest
		if json.Unmarshal(existingRaw, &prev) == nil {
			for _, orig := range prev.AllowedOrigins {
				o := strings.ToLower(strings.TrimSpace(orig))
				if strings.HasPrefix(o, "chrome-extension://") {
					id := strings.TrimSuffix(strings.TrimPrefix(o, "chrome-extension://"), "/")
					if isValidChromeExtensionID(id) {
						originSet["chrome-extension://"+id+"/"] = struct{}{}
					}
				}
			}
		}
	}

	for _, id := range newExtIDs {
		id = strings.ToLower(strings.TrimSpace(id))
		if isValidChromeExtensionID(id) {
			originSet["chrome-extension://"+id+"/"] = struct{}{}
		}
	}

	if len(originSet) == 0 {
		return false, nil
	}

	origins := make([]string, 0, len(originSet))
	for o := range originSet {
		origins = append(origins, o)
	}
	sort.Strings(origins)

	manifest := nativeHostManifest{
		Name:           nativeMessagingHostName,
		Description:    "GrabAll Download Manager Silent Auto-Launcher",
		Path:           filepath.Clean(exePath),
		Type:           "stdio",
		AllowedOrigins: origins,
	}

	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return false, err
	}

	if dir := filepath.Dir(manifestPath); dir != "" && dir != "." {
		_ = os.MkdirAll(dir, 0755)
	}
	tmp := manifestPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return false, err
	}
	_ = os.Remove(manifestPath)
	if err := os.Rename(tmp, manifestPath); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	return true, nil
}

// isDaemonReachable checks quickly if GrabAll's local HTTP API is already listening.
func isDaemonReachable(cfg *Config) bool {
	port := 17890
	if cfg != nil && cfg.Port > 0 {
		port = cfg.Port
	}
	client := &http.Client{Timeout: 400 * time.Millisecond}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/ping", port))
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// handleNativeMessagingStream processes one Chrome Native Messaging framed request
// (4-byte little-endian length prefix + UTF-8 JSON) and writes a framed JSON reply.
func handleNativeMessagingStream(in io.Reader, out io.Writer, launcher func(showWindow bool) (running bool, launched bool, err error)) error {
	var msgLen uint32
	if err := binary.Read(in, binary.LittleEndian, &msgLen); err != nil {
		return err
	}
	if msgLen == 0 || msgLen > 64*1024 {
		return fmt.Errorf("invalid native message length: %d", msgLen)
	}

	buf := make([]byte, msgLen)
	if _, err := io.ReadFull(in, buf); err != nil {
		return err
	}

	var req nativeHostRequest
	_ = json.Unmarshal(buf, &req)

	resp := nativeHostResponse{OK: true}
	if launcher != nil {
		running, launched, err := launcher(req.Show)
		resp.Running = running
		resp.Launched = launched
		if err != nil {
			resp.OK = false
			resp.Error = err.Error()
		}
	}

	payload, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	if err := binary.Write(out, binary.LittleEndian, uint32(len(payload))); err != nil {
		return err
	}
	_, err = out.Write(payload)
	return err
}

// runNativeMessagingHost handles a single Native Messaging invocation from Chrome/Brave/Edge,
// silently launching GrabAll in the background (or focusing its window) and exiting cleanly.
func runNativeMessagingHost(cfg *Config) {
	_ = handleNativeMessagingStream(os.Stdin, os.Stdout, func(showWindow bool) (bool, bool, error) {
		if isDaemonReachable(cfg) {
			if showWindow {
				_ = activateExistingInstance(cfg)
			}
			return true, false, nil
		}

		exePath, err := os.Executable()
		if err != nil || strings.TrimSpace(exePath) == "" {
			return false, false, fmt.Errorf("failed to resolve executable path")
		}
		var args []string
		if !showWindow {
			args = []string{"--tray"}
		}
		if err := startDetachedExecutable(exePath, args); err != nil {
			return false, false, err
		}
		return false, true, nil
	})
}
