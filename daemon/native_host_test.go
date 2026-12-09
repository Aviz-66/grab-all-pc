package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestNativeHostExtensionIDAndInvocationParsing(t *testing.T) {
	validID := "abcdefghijklmnopabcdefghijklmnop"
	validID2 := "ponmlkjihgfedcbaponmlkjihgfedcba"

	if !isValidChromeExtensionID(validID) {
		t.Fatalf("expected %q to be valid Chrome extension ID", validID)
	}
	if isValidChromeExtensionID("short") || isValidChromeExtensionID("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz") {
		t.Fatalf("expected invalid Chrome extension IDs to be rejected")
	}

	req1 := httptest.NewRequest(http.MethodPost, "/api/pair", nil)
	req1.Header.Set("X-GrabAll-Ext", validID)
	if got := extractExtensionIDFromRequest(req1); got != validID {
		t.Fatalf("extractExtensionIDFromRequest(header) = %q, want %q", got, validID)
	}

	req2 := httptest.NewRequest(http.MethodPost, "/api/pair", nil)
	req2.Header.Set("Origin", "chrome-extension://"+validID2)
	if got := extractExtensionIDFromRequest(req2); got != validID2 {
		t.Fatalf("extractExtensionIDFromRequest(origin) = %q, want %q", got, validID2)
	}

	if !isNativeMessagingInvocation([]string{"chrome-extension://" + validID + "/", "--parent-window=0"}) {
		t.Fatalf("expected Chrome native messaging args to be recognized")
	}
	if !isNativeMessagingInvocation([]string{"--native-host"}) {
		t.Fatalf("expected --native-host to be recognized")
	}
	if isNativeMessagingInvocation([]string{"--tray", "--port", "17890"}) {
		t.Fatalf("did not expect normal daemon flags to trigger native messaging mode")
	}

	isProto, showWin, cleaned := parseProtocolLaunchArgs([]string{"graball://start", "--port", "17890"})
	if !isProto || showWin || len(cleaned) != 2 {
		t.Fatalf("unexpected graball://start parse: isProto=%v show=%v cleaned=%v", isProto, showWin, cleaned)
	}

	isProto, showWin, cleaned = parseProtocolLaunchArgs([]string{"graball://show"})
	if !isProto || !showWin || len(cleaned) != 0 {
		t.Fatalf("unexpected graball://show parse: isProto=%v show=%v cleaned=%v", isProto, showWin, cleaned)
	}
}

func TestWriteNativeHostManifestFileMergesOrigins(t *testing.T) {
	tmpDir := t.TempDir()
	manifestPath := filepath.Join(tmpDir, nativeMessagingHostName+".json")
	id1 := "abcdefghijklmnopabcdefghijklmnop"
	id2 := "ponmlkjihgfedcbaponmlkjihgfedcba"

	// Should not write manifest when no valid extension ID exists yet
	written, err := writeNativeHostManifestFile(manifestPath, `C:\GrabAll\graball.exe`, "")
	if err != nil || written {
		t.Fatalf("expected no manifest write without valid ext ID, got written=%v err=%v", written, err)
	}

	// Write first ID
	written, err = writeNativeHostManifestFile(manifestPath, `C:\GrabAll\graball.exe`, id1)
	if err != nil || !written {
		t.Fatalf("first manifest write failed: written=%v err=%v", written, err)
	}

	// Merge second ID (e.g. user has both Chrome and Brave) & update path
	written, err = writeNativeHostManifestFile(manifestPath, `C:\NewPath\graball.exe`, id2)
	if err != nil || !written {
		t.Fatalf("second manifest write failed: written=%v err=%v", written, err)
	}

	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("failed reading manifest: %v", err)
	}
	var m nativeHostManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("failed parsing manifest JSON: %v", err)
	}
	if m.Name != nativeMessagingHostName || m.Type != "stdio" {
		t.Fatalf("unexpected manifest header: %+v", m)
	}
	if len(m.AllowedOrigins) != 2 {
		t.Fatalf("expected 2 merged origins, got %v", m.AllowedOrigins)
	}
	if m.AllowedOrigins[0] != "chrome-extension://"+id1+"/" || m.AllowedOrigins[1] != "chrome-extension://"+id2+"/" {
		t.Fatalf("unexpected allowed_origins: %v", m.AllowedOrigins)
	}
}

func TestHandleNativeMessagingStreamFraming(t *testing.T) {
	reqBytes, _ := json.Marshal(nativeHostRequest{Action: "launch", Show: true})
	var inBuf bytes.Buffer
	_ = binary.Write(&inBuf, binary.LittleEndian, uint32(len(reqBytes)))
	inBuf.Write(reqBytes)

	var outBuf bytes.Buffer
	gotShow := false
	err := handleNativeMessagingStream(&inBuf, &outBuf, func(showWindow bool) (bool, bool, error) {
		gotShow = showWindow
		return false, true, nil
	})
	if err != nil {
		t.Fatalf("handleNativeMessagingStream failed: %v", err)
	}
	if !gotShow {
		t.Fatalf("expected showWindow=true to be forwarded to launcher")
	}

	var respLen uint32
	if err := binary.Read(&outBuf, binary.LittleEndian, &respLen); err != nil {
		t.Fatalf("failed reading response length prefix: %v", err)
	}
	respPayload := make([]byte, respLen)
	if _, err := outBuf.Read(respPayload); err != nil {
		t.Fatalf("failed reading response payload: %v", err)
	}
	var resp nativeHostResponse
	if err := json.Unmarshal(respPayload, &resp); err != nil {
		t.Fatalf("failed unmarshaling response JSON: %v", err)
	}
	if !resp.OK || !resp.Launched {
		t.Fatalf("expected ok=true launched=true, got %+v", resp)
	}
}
