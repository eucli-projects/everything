package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"everything-devtools/common/toolutil"
)

func TestVerifyVisualTokensPlaceholder(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run(nil, &stdout, &stderr); code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr=%q)", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "[verify-visual-tokens] 未实现（占位）：视觉色号与间距设计令牌化（去硬编码）") {
		t.Fatalf("unexpected human output:\n%s", stdout.String())
	}
	for _, want := range []string{
		"1. 样式表与组件内联样式禁止裸写色号",
		"2. 所有视觉值统一经主题变量或设计令牌注入",
		"3. 静态门禁须递归覆盖全部样式与界面源码文件",
	} {
		if !strings.Contains(stdout.String(), want) {
			t.Fatalf("human output missing checklist item %q:\n%s", want, stdout.String())
		}
	}

	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"--json"}, &stdout, &stderr); code != 0 {
		t.Fatalf("expected --json exit 0, got %d (stderr=%q)", code, stderr.String())
	}
	var rep toolutil.PlaceholderReport
	if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, stdout.String())
	}
	if rep.Name != "verify-visual-tokens" || rep.Status != "unimplemented" || len(rep.Checklist) != 3 {
		t.Fatalf("unexpected report: %+v", rep)
	}

	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"--bad-flag"}, &stdout, &stderr); code != 2 {
		t.Fatalf("expected exit 2 on unknown flag, got %d", code)
	}
}
