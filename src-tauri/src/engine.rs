use std::io::Write;
use std::process::{ChildStdin, Command, Stdio};
use tauri::{AppHandle, Emitter, Manager};
use serde::Serialize;

use crate::EngineState;

pub struct RunningProcess {
    pub stdin: Option<ChildStdin>,
    pub pid: u32,
    pub run_id: u32,
    /// 启动这个进程的窗口 label：多窗口时据此判断谁的进程、
    /// 把输出事件只发给该窗口，并拒绝其他窗口同时再启动一个
    pub owner: String,
}

/// 带会话 ID 的事件载荷，用于前端精确过滤新旧进程事件
#[derive(Clone, Serialize)]
struct SessionEvent<T: Serialize> {
    run_id: u32,
    data: T,
}

#[derive(Clone, Serialize)]
struct SessionEnd {
    run_id: u32,
}

/// 过滤 macOS 系统噪音：Input Method Kit (IMK) 框架在 Tk/turtle 子进程
/// 与输入法服务交互时输出的无害警告，非用户代码错误
fn is_macos_system_noise(line: &str) -> bool {
    line.contains("IMKCFRunLoopWakeUpReliable")
        || line.contains("mach port for IMK")
        || line.contains("IMKInputController")
}

/// 逐行读取子进程输出并转发给前端。
///
/// 必须按字节读到换行再解码：`read_line` 遇到非法 UTF-8 会直接返回 Err，
/// 旧实现 `Err(_) => break` 等于把整条流永久掐断——Windows 中文系统上
/// 子进程一旦输出非 UTF-8 字节（如 GBK 中文），控制台从此再无任何输出，
/// 游戏也像卡死一样。这里用 lossy 解码，坏字节不会中断后续输出。
fn pipe_lines<R: std::io::Read + Send + 'static>(
    reader: R,
    app: AppHandle,
    target: String,
    event: &'static str,
    run_id: u32,
    skip_macos_noise: bool,
    emit_end: bool,
) {
    std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        let mut buf_reader = BufReader::new(reader);
        let mut raw: Vec<u8> = Vec::new();
        loop {
            raw.clear();
            match buf_reader.read_until(b'\n', &mut raw) {
                Ok(0) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&raw).to_string();
                    if line.is_empty() {
                        continue;
                    }
                    if skip_macos_noise && is_macos_system_noise(&line) {
                        continue;
                    }
                    let _ = app.emit_to(
                        target.as_str(),
                        event,
                        SessionEvent { run_id, data: line },
                    );
                }
                Err(_) => break,
            }
        }
        if emit_end {
            let _ = app.emit_to(target.as_str(), "engine:stdout:end", SessionEnd { run_id });
        }
    });
}

#[tauri::command]
pub fn run_script(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, EngineState>,
    working_dir: String,
    python_path: String,
    engine_dir: String,
    script_path: Option<String>,
    run_id: u32,
) -> Result<(), String> {
    let owner = window.label().to_string();
    let mut process_guard = state.process.lock().map_err(|e| e.to_string())?;

    // 同一时间只允许一个窗口运行游戏：其他窗口正在跑时直接拒绝，
    // 不能像以前那样「静默杀掉旧进程」——那会把另一个窗口正在玩的游戏打断
    if let Some(existing) = process_guard.as_ref() {
        if existing.owner != owner {
            return Err("另一个窗口正在运行程序，请先到那个窗口停止".to_string());
        }
    }

    if process_guard.is_some() {
        stop_script_process(&mut process_guard)?;
    }

    let target_arg = script_path.as_deref().unwrap_or("");
    // 路径通过 argv 传递（sys.argv），避免拼进 Python 字符串字面量：
    // Windows 路径 C:\Users 的 \U 会触发 Unicode 转义 SyntaxError
    let start_cmd = "import sys; sys.path.insert(0, sys.argv[1]); from bingo_engine import start_game; start_game(sys.argv[2], sys.argv[3])";

    let mut cmd = Command::new(&python_path);
    cmd.arg("-u")
        .arg("-c")
        .arg(start_cmd)
        .arg(&engine_dir)
        .arg(&working_dir)
        .arg(target_arg)
        .current_dir(&working_dir)
        .env("PYTHONPATH", &engine_dir)
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn()
        .map_err(|e| format!("Failed to spawn Python process: {}", e))?;

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    // stdout / stderr 读取线程（只发给启动它的窗口）
    pipe_lines(stdout, app.clone(), owner.clone(), "engine:stdout", run_id, false, true);
    pipe_lines(stderr, app.clone(), owner.clone(), "engine:stderr", run_id, true, false);

    // 保存 stdin 和 pid 供 send_stdin/stop_script 使用
    *process_guard = Some(RunningProcess { stdin, pid, run_id, owner: owner.clone() });
    drop(process_guard);

    // 进程等待线程：直接用 child.wait()，不再轮询 tasklist
    let app_finish = app.clone();
    let rid = run_id;
    let target = owner;
    std::thread::spawn(move || {
        let _ = child.wait();  // 阻塞直到进程退出，跨平台通用
        clear_finished_process(&app_finish, &target, pid, rid);
        let _ = app_finish.emit_to(target.as_str(), "engine:finished", SessionEnd { run_id: rid });
    });

    Ok(())
}

#[tauri::command]
pub fn stop_script(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, EngineState>,
) -> Result<(), String> {
    let label = window.label();
    let mut process_guard = state.process.lock().map_err(|e| e.to_string())?;
    // 只允许停止本窗口启动的进程，不能把别的窗口正在玩的游戏停掉
    if process_guard.as_ref().map(|p| p.owner != label).unwrap_or(false) {
        return Ok(());
    }
    stop_script_process(&mut process_guard)
}

/// 窗口关闭时调用：只停掉这个窗口自己启动的程序
pub fn stop_engine_for(app: &AppHandle, label: &str) {
    let state = app.state::<EngineState>();
    let Ok(mut process_guard) = state.process.lock() else { return };
    if process_guard.as_ref().map(|p| p.owner == label).unwrap_or(false) {
        let _ = stop_script_process(&mut process_guard);
    }
}

/// 应用退出兜底：停掉仍在运行的唯一引擎进程。
pub fn stop_all_engines(app: &AppHandle) {
    let state = app.state::<EngineState>();
    let Ok(mut process_guard) = state.process.lock() else { return };
    let _ = stop_script_process(&mut process_guard);
}

/// 自然退出后释放运行槽位；核对身份，避免旧等待线程清掉同窗口后来启动的新进程。
fn clear_finished_process(app: &AppHandle, owner: &str, pid: u32, run_id: u32) {
    let state = app.state::<EngineState>();
    let Ok(mut process_guard) = state.process.lock() else { return };
    let is_finished = process_guard
        .as_ref()
        .map(|p| p.owner == owner && p.pid == pid && p.run_id == run_id)
        .unwrap_or(false);
    if is_finished {
        *process_guard = None;
    }
}

fn stop_script_process(process: &mut Option<RunningProcess>) -> Result<(), String> {
    if let Some(mut proc) = process.take() {
        let pid = proc.pid;

        // 先关闭 stdin：Python 阻塞在 input()/readline() 时 SIGTERM 无法中断，
        // 关闭管道后 readline() 返回空串，_safe_input 会主动 raise SystemExit
        drop(proc.stdin.take());

        #[cfg(unix)]
        unsafe {
            libc::kill(pid as i32, libc::SIGTERM);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use std::process::Stdio;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            // 不等待 taskkill 完成，防止阻塞 mutex 导致 UI 卡死
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn send_stdin(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, EngineState>,
    data: String,
) -> Result<(), String> {
    let label = window.label();
    let mut process_guard = state.process.lock().map_err(|e| e.to_string())?;

    if let Some(proc) = process_guard.as_mut() {
        if proc.owner != label {
            return Ok(());
        }
        if let Some(ref mut stdin) = proc.stdin {
            let _ = stdin.write_all(format!("{}\n", data).as_bytes());
            let _ = stdin.flush();
        }
    }

    Ok(())
}

/// 代码模式：逐字符发送输入，不追加换行
#[tauri::command]
pub fn send_stdin_data(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, EngineState>,
    data: String,
) -> Result<(), String> {
    let label = window.label();
    let mut process_guard = state.process.lock().map_err(|e| e.to_string())?;

    if let Some(proc) = process_guard.as_mut() {
        if proc.owner != label {
            return Ok(());
        }
        if let Some(ref mut stdin) = proc.stdin {
            let _ = stdin.write_all(data.as_bytes());
            let _ = stdin.flush();
        }
    }

    Ok(())
}

/// 代码模式：异步运行 Python 脚本文件
#[tauri::command]
pub fn run_script_file(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, EngineState>,
    working_dir: String,
    python_path: String,
    script_path: String,
    source_path: Option<String>,
    run_id: u32,
) -> Result<(), String> {
    let owner = window.label().to_string();
    let mut process_guard = state.process.lock().map_err(|e| e.to_string())?;

    // 同一时间只允许一个窗口运行程序（游戏模式 / 代码模式共用这一个进程槽位）
    if let Some(existing) = process_guard.as_ref() {
        if existing.owner != owner {
            return Err("另一个窗口正在运行程序，请先到那个窗口停止".to_string());
        }
    }

    if process_guard.is_some() {
        stop_script_process(&mut process_guard)?;
    }

    // 只确认脚本存在：内容交给包装脚本自己读取，这样 compile() 的文件名和行号
    // 才能和编辑器里学生看到的完全一致
    std::fs::metadata(&script_path).map_err(|e| format!("Failed to read script: {}", e))?;

    // 学生代码的执行块：用 exec(compile(src, 真实文件名, 'exec')) 运行，
    // 绝不能把源码直接拼进包装脚本——那样报错行号会整体后移（包装头有几十行），
    // 学生看到的行号和编辑器对不上。路径通过 sys.argv 传入，避免 Windows 路径的
    // 反斜杠被当成 Python 字符串转义（C:\Users 的 \U）。
    let run_user_block = r#"_bingo_path = _sys.argv[1]
_bingo_name = _sys.argv[2] or _bingo_path
_sys.argv = [_bingo_name]
with open(_bingo_path, 'rb') as _bingo_fh:
    _bingo_src = _bingo_fh.read()
_bingo_g = {'__name__': '__main__', '__file__': _bingo_name}
try:
    exec(compile(_bingo_src, _bingo_name, 'exec'), _bingo_g)
except SystemExit:
    raise
except BaseException:
    _bt, _bv, _btb = _sys.exc_info()
    _self_file = _os.path.abspath(__file__)
    while _btb is not None and _os.path.abspath(_btb.tb_frame.f_code.co_filename) == _self_file:
        _btb = _btb.tb_next
    _traceback.print_exception(_bt, _bv, _btb)
    _sys.exit(1)
"#;

    // 包装脚本：覆盖 builtins.input 以优雅处理 EOFError（Windows 停止进程时 stdin 关闭）
    let wrapped_script = format!(
        "import builtins as _bi, sys as _sys, os as _os, traceback as _traceback\n\
         _input_ref = _sys.stdin\n\
         _write_ref = _sys.stdout.write\n\
         _flush_ref = _sys.stdout.flush\n\
         _stdin_closed = False\n\
         def _safe_input(prompt=''):\n\
         \x20   global _stdin_closed\n\
         \x20   if _stdin_closed:\n\
         \x20       \x20   raise SystemExit\n\
         \x20   _write_ref(str(prompt) + '__BINGO_WAITING_INPUT__\\n')\n\
         \x20   _flush_ref()\n\
         \x20   try:\n\
         \x20       \x20   line = _input_ref.readline()\n\
         \x20       \x20   if not line:\n\
         \x20       \x20       \x20   _stdin_closed = True\n\
         \x20       \x20       \x20   raise SystemExit\n\
         \x20       \x20   return line.rstrip('\\n')\n\
         \x20   except (EOFError, OSError):\n\
         \x20       \x20   _stdin_closed = True\n\
         \x20       \x20   raise SystemExit\n\
         _bi.input = _safe_input\n\
         # turtle 关窗拦截：在 mainloop 启动前注入 WM_DELETE_WINDOW 处理器，\n\
         # 用户点关闭按钮时直接 _exit(0) 杀掉进程，避免窗口销毁但进程假死\n\
         def _ide_turtle_close(*_a):\n\
         \x20   _os._exit(0)\n\
         def _ide_install_turtle_hook():\n\
         \x20   try:\n\
         \x20       \x20   import turtle as _t\n\
         \x20       \x20   _orig_ml = _t.mainloop\n\
         \x20       \x20   def _patched_mainloop(*a, **kw):\n\
         \x20       \x20       \x20   try:\n\
         \x20       \x20       \x20       \x20   _root = _t.getscreen().getcanvas().winfo_toplevel()\n\
         \x20       \x20       \x20       \x20   _root.protocol('WM_DELETE_WINDOW', _ide_turtle_close)\n\
         \x20       \x20       \x20   except Exception:\n\
         \x20       \x20       \x20       \x20   pass\n\
         \x20       \x20       \x20   return _orig_ml(*a, **kw)\n\
         \x20       \x20   _t.mainloop = _patched_mainloop\n\
         \x20       \x20   _t.done = _patched_mainloop\n\
         \x20   except Exception:\n\
         \x20       \x20   pass\n\
         import builtins as _bi2\n\
         _orig_import = _bi2.__import__\n\
         def _hooked_import(name, *args, **kwargs):\n\
         \x20   _mod = _orig_import(name, *args, **kwargs)\n\
         \x20   if name == 'turtle':\n\
         \x20       \x20   _ide_install_turtle_hook()\n\
         \x20   return _mod\n\
         _bi2.__import__ = _hooked_import\n\
         {}\n\
         # IDE 收尾：学生未写 turtle.done() 时用 after() 保活窗口，防止闪退\n\
         try:\n\
         \x20   _tm = _sys.modules.get('turtle')\n\
         \x20   _scr_cls = getattr(_tm, 'Turtle', None)\n\
         \x20   _tsc = getattr(_scr_cls, '_screen', None) if _scr_cls else None\n\
         \x20   if _tsc is not None:\n\
         \x20       \x20   _root = _tsc._root\n\
         \x20       \x20   _root.protocol('WM_DELETE_WINDOW', _ide_turtle_close)\n\
         \x20       \x20   def _ide_keepalive():\n\
         \x20       \x20       \x20   try:\n\
         \x20       \x20       \x20       \x20   if _root.winfo_exists():\n\
         \x20       \x20       \x20       \x20       \x20   _root.after(200, _ide_keepalive)\n\
         \x20       \x20       \x20       \x20   else:\n\
         \x20       \x20       \x20       \x20       \x20   _os._exit(0)\n\
         \x20       \x20       \x20   except Exception:\n\
         \x20       \x20       \x20       \x20   _os._exit(0)\n\
         \x20       \x20   _root.after(200, _ide_keepalive)\n\
         \x20       \x20   _tm.mainloop()\n\
         except Exception:\n\
         \x20   pass\n",
        run_user_block
    );
    let wrapped_path = format!("{}.wrapped.py", script_path);
    std::fs::write(&wrapped_path, &wrapped_script)
        .map_err(|e| format!("Failed to write wrapped script: {}", e))?;

    let mut cmd = Command::new(&python_path);
    cmd.arg("-u")
        .arg(&wrapped_path)
        // argv[1] = 本次要运行的临时脚本；argv[2] = 学生真实文件路径（用于报错定位）
        .arg(&script_path)
        .arg(source_path.unwrap_or_default())
        .current_dir(&working_dir)
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn()
        .map_err(|e| format!("Failed to spawn Python process: {}", e))?;

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    // stdout / stderr 读取线程（只发给启动它的窗口）
    pipe_lines(stdout, app.clone(), owner.clone(), "engine:stdout", run_id, false, true);
    pipe_lines(stderr, app.clone(), owner.clone(), "engine:stderr", run_id, true, false);

    // 保存 stdin 和 pid 供 send_stdin/stop_script 使用
    *process_guard = Some(RunningProcess { stdin, pid, run_id, owner: owner.clone() });
    drop(process_guard);

    // 进程等待线程：直接用 child.wait()，不再轮询 tasklist
    let app_finish = app.clone();
    let rid = run_id;
    let target = owner;
    std::thread::spawn(move || {
        let _ = child.wait();  // 阻塞直到进程退出，跨平台通用
        clear_finished_process(&app_finish, &target, pid, rid);
        let _ = app_finish.emit_to(target.as_str(), "engine:finished", SessionEnd { run_id: rid });
    });

    Ok(())
}
