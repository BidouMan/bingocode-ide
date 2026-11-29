use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 找一个还没被占用的窗口 label（win-2、win-3…）。
/// 空闲编号会被复用，这样关掉窗口后再新建时，
/// 对应的项目目录（default-2…）也会被复用，不会越攒越多。
fn next_window_label(app: &AppHandle) -> String {
    let mut n = 2u32;
    loop {
        let label = format!("win-{n}");
        if app.get_webview_window(&label).is_none() {
            return label;
        }
        n += 1;
    }
}

/// 在当前进程里再开一个独立窗口（项目菜单 →「新建窗口」）。
/// 每个窗口有自己的界面状态和独立的默认项目目录；
/// 游戏同一时间只允许一个窗口运行（见 engine.rs 里的归属判断）。
#[tauri::command]
pub fn create_window(app: AppHandle) -> Result<String, String> {
    let label = next_window_label(&app);

    // 新窗口沿用主窗口当前大小，避免用户调过尺寸后新窗口又回到默认值
    let (width, height) = app
        .get_webview_window("main")
        .and_then(|w| {
            let size = w.inner_size().ok()?;
            let scale = w.scale_factor().ok()?;
            let logical = size.to_logical::<f64>(scale);
            Some((logical.width, logical.height))
        })
        .unwrap_or((1000.0, 650.0));

    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into()))
        .title("BingoCode IDE")
        .inner_size(width, height)
        .min_inner_size(960.0, 600.0)
        .decorations(true)
        .center()
        .visible(true);

    // 透明标题栏只有 macOS 支持，Windows 走原生标题栏
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Transparent)
        .hidden_title(true);

    // Windows/Linux 保留深色启动底避免白闪；macOS 沿用系统原生窗口背景，
    // 让透明标题栏保持原来的浅色，而不是透出深色窗口底。
    #[cfg(not(target_os = "macos"))]
    let builder = builder.background_color(tauri::window::Color(26, 27, 38, 255));

    let webview = builder
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| format!("新建窗口失败: {}", e))?;

    // 关闭窗口时收掉这个窗口自己的终端和游戏进程，避免残留孤儿进程
    let app_for_event = app.clone();
    let label_for_event = label.clone();
    webview.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            crate::shell::stop_shell_for(&app_for_event, &label_for_event);
            crate::engine::stop_engine_for(&app_for_event, &label_for_event);
        }
    });

    Ok(label)
}
