// desktop 是 Mechbox 的桌面端：Wails v3 应用，与技能库(Library)同进程运行。
//
// 在本目录运行(需要 wails3 CLI 与 pnpm):
//
//	wails3 dev     # 开发模式，前端热更新
//	wails3 build   # 构建到 bin/
//
// 未构建前端时 frontend/dist 只有占位文件，纯 Go 的 go build / go vet / go test 仍然可以通过。
package main

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/updater"

	"github.com/tiaot33/mechbox/cmd/desktop/internal/release"
	"github.com/tiaot33/mechbox/cmd/desktop/internal/system"
	"github.com/tiaot33/mechbox/internal/library"
)

// assets 是前端构建产物;all: 前缀让占位的点文件也被嵌入，保证目录非空时可编译。
//
//go:embed all:frontend/dist
var assets embed.FS

// mainWindowName 是主窗口的名字。
const mainWindowName = "main"

// bundleID 是应用的标识，与 build/config.yml 的 productIdentifier 相同;也用作单实例锁的 ID。
const bundleID = "com.tiaot33.mechbox"

func main() {
	// 更新时 Wails 会把自己再启动一份来替换 app;那一份在这里做完替换就退出，不碰技能库。
	updater.HandleHelperMode()
	path, err := defaultLibraryPath()
	if err == nil {
		err = run(path)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		system.ShowStartupError(startupErrorText(err, path))
		os.Exit(1)
	}
}

// run 先建好 app(单实例检查在这里，第二个实例随即退出，不会打开技能库),再打开技能库，
// 然后建好设置、自动检查更新、自动推送、Dock 角标、卸载与新版本这几块，交给两个绑定服务后运行。
func run(path string) error {
	var shell atomic.Pointer[AppService]
	var removal *uninstaller
	app := application.New(application.Options{
		Name:        "Mechbox",
		Description: "管理 coding agent 的 Agent Skills",
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		MarshalError: marshalError,
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: singleInstanceID(path),
			// 技能库打开(升级数据库可能要一会儿)前窗口还没交给 AppService,这时再启动一份不用做什么：窗口随后就会显示。
			OnSecondInstanceLaunch: func(application.SecondInstanceData) {
				if a := shell.Load(); a != nil {
					a.showWindow()
				}
			},
		},
		// 不让 macOS 在最后一个窗口关闭时退出：留在菜单栏时窗口只是隐藏，退出与否由 AppService 按设置决定。
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		// 卸载时等各服务关闭、技能库关上以后才删数据库。macOS 上 Run 不返回，只能放在 PostShutdown;
		// server 模式下 PostShutdown 在 Quit 的 goroutine 里跑,Run 可能先返回、进程随即退出，所以 Run 之后再调一次(只做一遍)。
		// 两处都在 Run 开始以后，那时 removal 已经建好。
		PostShutdown: func() { removal.afterShutdown() },
	})
	lib, restoreWSL, err := openServiceLibrary(path)
	if err != nil {
		return err
	}

	windowOptions := application.WebviewWindowOptions{
		Name:      mainWindowName,
		Title:     "Mechbox",
		Width:     1400,
		Height:    880,
		MinWidth:  1000,
		MinHeight: 640,
		Mac: application.MacWindow{
			InvisibleTitleBarHeight: 50,
			// 毛玻璃要求 WebView 透明，这在 Wails v3 里只有带 private_mac_apis 构建标签时才生效
			// (Taskfile 已默认加上);不带时 WebView 仍画白底，毛玻璃透不出来。
			Backdrop: application.MacBackdropTranslucent,
			TitleBar: application.MacTitleBarHiddenInset,
		},
		// 透明背景让 macOS 原生毛玻璃透出来;底色由前端的半透明层给出。Windows 上的标题栏与底色见 system.SetWindowOptions。
		BackgroundColour: application.NewRGBA(0, 0, 0, 0),
		URL:              "/",
	}
	system.SetWindowOptions(&windowOptions)
	window := app.Window.NewWithOptions(windowOptions)

	libraryService, appService := newServices(path, lib, app.Event, app.Logger, func() { go app.Quit() })
	libraryService.restoreWSL = restoreWSL
	removal = appService.removal
	appService.attach(app, window, release.New(appVersion(), filepath.Dir(path), app.Updater, library.ProxyFunc(lib), func(next http.RoundTripper) http.RoundTripper {
		return library.GitHubMirrorTransport(lib, next)
	}))
	// 绑定方法返回的错误只经服务自己的 MarshalError 编码(上面应用级的那个管不到方法调用);
	// 不挂上时 Wails 直接编码 error 值，errors.Join 包着的 *library.Error 会编成 {},前端拿不到 code 与 details。
	// LibraryService 先启动、后关闭：AppService 启动时读设置，关闭时停下后台的检查与推送，都要技能库开着。
	app.RegisterService(application.NewServiceWithOptions(libraryService, application.ServiceOptions{MarshalError: marshalError}))
	app.RegisterService(application.NewServiceWithOptions(appService, application.ServiceOptions{MarshalError: marshalError}))
	shell.Store(appService)

	err = app.Run()
	removal.afterShutdown()
	return err
}

// newServices 建好两个绑定服务和它们共用的几块：应用设置、轮流读来源、Dock 角标、自动检查更新、自动推送与卸载。
// app、窗口与新版本由 run 经 AppService.attach 补上;测试用它得到和运行时同样接好的一套。
func newServices(path string, lib *library.Library, events emitter, log *slog.Logger, quit func()) (*LibraryService, *AppService) {
	settings := newSettingsStore(lib, events, log)
	reads := newSourceReads()
	badge := &dockBadge{lib: lib, settings: settings}
	pushes := newAutoPush(lib, events, log)
	libraryService := &LibraryService{path: path, lib: lib, settings: settings, pushes: pushes, reads: reads}
	appService := &AppService{
		settings: settings,
		checks:   newAutoCheck(lib, settings, reads, badge, events, log),
		pushes:   pushes,
		badge:    badge,
		removal:  newUninstaller(lib, path, quit),
	}
	settings.changed = appService.settingsChanged
	return libraryService, appService
}

// singleInstanceID 是单实例锁的 ID:打开真实技能库时是 bundleID,不管是装好的 app 还是用 MECHBOX_LIBRARY 指向它的开发版;
// 打开别的数据库时按它的位置另取一个，让各工作区用各自开发数据的开发版窗口同时开着，互不把对方带到前台。
// 位置先规范成唯一的写法(见 resolveLibraryPath),同一个数据库换一种路径写法、建库前后都是同一把锁。
func singleInstanceID(path string) string {
	path = resolveLibraryPath(path)
	if real, err := realLibraryPath(); err == nil && resolveLibraryPath(real) == path {
		return bundleID
	}
	sum := sha256.Sum256([]byte(path))
	// Linux 上 ID 是 D-Bus 名字，每一段不能以数字开头，所以加 db 前缀。
	return bundleID + ".db" + hex.EncodeToString(sum[:8])
}

// resolveLibraryPath 把数据库位置规范成唯一的写法：已存在的部分解析掉符号链接，还没建出来的目录与文件原样接在后面，所以建库前后得到同一个结果;
// 所在的卷不区分大小写时整个路径换成小写，换一种大小写写法也得到同一个结果，不管磁盘上建出来的是哪种大小写。只用来比较，不用来打开文件。
func resolveLibraryPath(path string) string {
	existing, missing := path, ""
	for {
		if resolved, err := filepath.EvalSymlinks(existing); err == nil {
			path = filepath.Join(resolved, missing)
			if !system.CaseSensitive(resolved) {
				path = strings.ToLower(path)
			}
			return path
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			return path
		}
		missing = filepath.Join(filepath.Base(existing), missing)
		existing = parent
	}
}

// marshalError 把绑定方法返回的任意 error 规范成 *library.Error 再编码，
// 前端从错误的 cause 里拿到稳定的 code 与 details;归类规则只在 Library 里写一份。
func marshalError(err error) []byte {
	data, marshalErr := json.Marshal(library.ErrorOf(err))
	if marshalErr != nil {
		// 返回 nil 时 Wails 退回默认的错误编码。
		return nil
	}
	return data
}
