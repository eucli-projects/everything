package main

import (
	"io"
	"os"

	"everything-devtools/common/toolutil"
)

var spec = toolutil.PlaceholderSpec{
	Name:        "verify-visual-tokens",
	Title:       "视觉色号与间距设计令牌化（去硬编码）",
	WhenNeeded:  "包含图形界面、前端样式或主题系统的仓库需要；无界面纯后端/纯 CLI 仓直接删除",
	WhatToBuild: "按本仓实际 UI 技术栈落地静态门禁或样式单测，拦截组件与样式中裸写色号与固定间距字面量，强制统一走设计令牌/主题变量（落位后删除本占位）",
	Checklist: []string{
		"样式表与组件内联样式禁止裸写色号（hex/rgb/hsl）及固定间距、圆角字面量",
		"所有视觉值统一经主题变量或设计令牌注入，并校验令牌定义完整与对比度合规",
		"静态门禁须递归覆盖全部样式与界面源码文件，避免拆文件后漏检",
	},
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	return toolutil.RunPlaceholder(spec, args, stdout, stderr)
}
