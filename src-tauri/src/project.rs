//! 项目相关命令：默认项目初始化、素材导入项目、临时脚本、引擎资源目录。

use crate::fs_ops::{normalize_path_string, path_exists_impl, remove_path_retry};
use tauri::Manager;

#[tauri::command]
pub(crate) fn init_default_project(window: tauri::WebviewWindow) -> Result<String, String> {
    // 跨平台默认项目目录
    // Mac: ~/BingoCodeIDE/Projects/default
    // Windows: %USERPROFILE%\BingoCodeIDE\Projects\default
    // 多窗口时各窗口使用自己的目录（default、default-2、default-3…），
    // 避免第二个窗口初始化时把第一个窗口正在编辑的素材清掉
    let home = user_home_dir()?;
    let projects_dir = home.join("BingoCodeIDE").join("Projects");
    let dir_name = default_project_dir_name(window.label());
    let project_root = projects_dir.join(&dir_name);

    // 清理上次异常退出（解包换目录途中崩溃）留下的临时目录
    cleanup_stale_swap_dirs(&projects_dir, &dir_name);

    // 启动时清理默认项目目录中的旧资源（保留目录结构）
    let _ = clean_default_project_assets(&project_root);

    // 创建项目目录结构
    let sprites_dir = project_root.join("assets").join("sprites");
    let maps_dir = project_root.join("assets").join("maps");
    let sounds_dir = project_root.join("assets").join("sounds");
    let code_dir = project_root.join("code");
    std::fs::create_dir_all(&sprites_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&maps_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&sounds_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&code_dir).map_err(|e| e.to_string())?;

    Ok(project_root.to_string_lossy().to_string())
}

/// 窗口 label → 默认项目目录名。
/// 主窗口沿用原来的 default（保持老用户项目位置不变）；
/// 新建窗口的 label 形如 win-2，对应目录 default-2。
fn default_project_dir_name(label: &str) -> String {
    if label == "main" {
        "default".to_string()
    } else {
        format!("default-{}", label.strip_prefix("win-").unwrap_or(label))
    }
}

/// 清理项目目录旁边由「打开项目」事务替换留下的临时目录：
/// - `.<dir>.incoming-<pid>-<序号>`：解包途中崩溃的临时工作区
/// - `.<dir>.backup-<pid>-<序号>`：替换成功后没来得及删除的旧工作区
/// 同一个窗口 label 不会并发存在，所以这些目录一定是上次异常退出的残留。
fn cleanup_stale_swap_dirs(projects_dir: &std::path::Path, dir_name: &str) {
    let Ok(entries) = std::fs::read_dir(projects_dir) else {
        return;
    };
    let incoming = format!(".{}.incoming-", dir_name);
    let backup = format!(".{}.backup-", dir_name);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(&incoming) || name.starts_with(&backup) {
            remove_path_retry(&entry.path());
        }
    }
}

/// 用户主目录。
/// Windows 上优先 USERPROFILE：HOME 可能被 Git 等工具设成空串或 /c/Users/... 形式，
/// 空串会让项目目录退化成「相对当前工作目录」，跑到安装目录或桌面附近去。
fn user_home_dir() -> Result<std::path::PathBuf, String> {
    let keys: &[&str] = if cfg!(windows) {
        &["USERPROFILE", "HOME"]
    } else {
        &["HOME"]
    };
    for key in keys {
        let Ok(value) = std::env::var(key) else { continue };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        let path = std::path::PathBuf::from(value);
        if path.is_absolute() {
            return Ok(path);
        }
    }
    Err("Cannot find home directory".to_string())
}

fn clean_default_project_assets(project_root: &std::path::Path) -> Result<(), String> {
    for subdir in &["assets/sprites", "assets/maps", "assets/sounds", "code"] {
        let dir = project_root.join(subdir);
        if dir.exists() {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    remove_path_retry(&path);
                }
            }
        }
    }
    // 清理临时脚本文件
    remove_path_retry(&project_root.join(".temp_run.py"));
    Ok(())
}

#[tauri::command]
pub(crate) fn copy_file_to_project(src: String, project_root: String, relative_path: String) -> Result<String, String> {
    let dst = std::path::Path::new(&project_root).join(&relative_path);
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::copy(&src, &dst).map_err(|e| format!("复制文件失败: {}", e))?;
    Ok(dst.to_string_lossy().to_string())
}

#[tauri::command]
pub(crate) fn extract_bgs_to_project(bgs_path: String, project_root: String, sprite_name: String) -> Result<String, String> {
    let target_dir = std::path::Path::new(&project_root)
        .join("assets").join("sprites").join(&sprite_name);
    std::fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;

    let data = std::fs::read(&bgs_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data))
        .map_err(|e| format!("无法解析 .bgs 文件: {}", e))?;
    zip.extract(&target_dir)
        .map_err(|e| format!("解压 .bgs 失败: {}", e))?;

    Ok(target_dir.to_string_lossy().to_string())
}

#[tauri::command]
pub(crate) fn extract_bgm_to_project(bgm_path: String, project_root: String, map_name: String) -> Result<String, String> {
    let target_dir = std::path::Path::new(&project_root)
        .join("assets").join("maps").join(&map_name);
    std::fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;

    let data = std::fs::read(&bgm_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data))
        .map_err(|e| format!("无法解析 .bgm 文件: {}", e))?;
    zip.extract(&target_dir)
        .map_err(|e| format!("解压 .bgm 失败: {}", e))?;

    Ok(target_dir.to_string_lossy().to_string())
}

#[tauri::command]
pub(crate) fn get_engine_assets_dir(app: tauri::AppHandle) -> Result<String, String> {
    let resource_dir = app.path().resource_dir().map_err(|e| e.to_string())?;

    // dev 模式优先用源码树的 engine/assets：
    // target/debug/_up_/ 是 Tauri 增量复制的资源副本，资源目录重组后会残留旧结构
    // （如 sprites/images、sprites/packages），命中它会让内置精灵库扫出过期分类
    #[cfg(debug_assertions)]
    {
        if let Ok(cwd) = std::env::current_dir() {
            let mut cur = cwd.as_path();
            for _ in 0..4 {
                let test = cur.join("engine");
                if path_exists_impl(&test.join("assets")) || path_exists_impl(&test.join("bingo_engine.py")) {
                    return Ok(normalize_path_string(&test.join("assets")));
                }
                match cur.parent() {
                    Some(p) => cur = p,
                    None => break,
                }
            }
        }
    }

    // 打包后资源布局（tauri.conf.json 列表格式）：
    //   "../engine/assets/**/*" 中的 ../ 会被 Tauri 替换为 _up_/，
    //   实际路径: $RESOURCE/_up_/engine/assets/
    //
    // dev 模式下 resource_dir 可能指向 src-tauri/，需要往上找项目根的 engine/
    let candidates = [
        resource_dir.join("engine"),
        resource_dir.join("_up_").join("engine"),
        resource_dir.join("..").join("engine"),
    ];

    for c in &candidates {
        if path_exists_impl(&c.join("assets")) || path_exists_impl(&c.join("bingo_engine.py")) {
            let assets_dir = c.join("assets");
            return Ok(normalize_path_string(&assets_dir));
        }
    }

    // 从 resource_dir 往上找
    let mut cur = resource_dir.as_path();
    for _ in 0..5 {
        if let Some(p) = cur.parent() {
            cur = p;
            let test = cur.join("engine");
            if path_exists_impl(&test.join("assets")) || path_exists_impl(&test.join("bingo_engine.py")) {
                return Ok(normalize_path_string(&test.join("assets")));
            }
        } else {
            break;
        }
    }

    // dev 模式：从 cwd 找
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = cwd.as_path();
        for _ in 0..4 {
            let test = cur.join("engine");
            if path_exists_impl(&test.join("assets")) || path_exists_impl(&test.join("bingo_engine.py")) {
                return Ok(normalize_path_string(&test.join("assets")));
            }
            match cur.parent() {
                Some(p) => cur = p,
                None => break,
            }
        }
    }

    // 最终回退
    Ok(normalize_path_string(&resource_dir.join("engine").join("assets")))
}

#[tauri::command]
pub(crate) fn save_temp_script(project_dir: String, content: String) -> Result<String, String> {
    use std::io::Write;
    let dir = if project_dir.is_empty() {
        std::env::temp_dir()
    } else {
        std::path::PathBuf::from(&project_dir)
    };
    let temp_path = dir.join(".temp_run.py");
    if let Some(parent) = temp_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建临时目录失败: {}", e))?;
    }
    let mut file = std::fs::File::create(&temp_path).map_err(|e| format!("创建临时文件失败: {}", e))?;
    file.write_all(content.as_bytes()).map_err(|e| format!("写入临时文件失败: {}", e))?;
    file.sync_all().map_err(|e| format!("同步临时文件失败: {}", e))?;
    Ok(temp_path.to_str().ok_or("路径包含无效字符")?.to_string())
}

#[tauri::command]
pub(crate) fn cleanup_temp_script(project_dir: String) -> Result<(), String> {
    let dir = if project_dir.is_empty() {
        std::env::temp_dir()
    } else {
        std::path::PathBuf::from(&project_dir)
    };
    let temp_path = dir.join(".temp_run.py");
    if temp_path.exists() {
        std::fs::remove_file(&temp_path).map_err(|e| e.to_string())?;
    }
    Ok(())
}
