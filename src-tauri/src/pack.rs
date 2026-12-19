//! 工程打包/解包（.bc 文件）。

use crate::fs_ops::{remove_path_retry, remove_path_retry_result, rename_retry};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

// 同一进程可能开多个窗口；临时文件 / 目录不能只用 pid，否则两个窗口同时
// 保存同一个 .bc 或操作同名工作区时会共用临时路径，互相覆盖。
static TEMP_SERIAL: AtomicU64 = AtomicU64::new(0);

/// 在目标同目录生成一个隐藏临时路径（同盘才能用 rename 原子替换）。
fn temp_sibling(path: &Path, tag: &str) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or_else(|| "路径无效".to_string())?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "路径无效".to_string())?;
    let serial = TEMP_SERIAL.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!(
        ".{}.{}-{}-{}",
        name,
        tag,
        std::process::id(),
        serial
    )))
}

#[tauri::command]
pub(crate) fn pack_bingo(workspace_dir: String, output_path: String) -> Result<(), String> {
    use std::io::{Read, Write};
    use zip::write::FileOptions;

    let workspace = std::path::Path::new(&workspace_dir);
    if !workspace.exists() {
        return Err("工作目录不存在".to_string());
    }

    let output = std::path::Path::new(&output_path);
    if let Some(parent) = output.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
    }

    // 先写隐藏临时文件，全部成功后再整体替换旧 .bc：
    // 打包中途失败（文件被占用 / 磁盘满）不会把上一次成功的项目包截断成坏文件。
    // 临时文件名以 . 开头，打包时会被 add_dir_to_zip 跳过，不会被打进包里。
    // 每次保存使用独立临时文件，避免多窗口同时保存同一路径时互相覆盖。
    let tmp_path = temp_sibling(output, "packing")?;
    remove_path_retry(&tmp_path);
    // 兼容清理早期版本留下的固定名临时文件
    if let Some(file_name) = output.file_name().and_then(|n| n.to_str()) {
        remove_path_retry(&output.with_file_name(format!(".{}.packing", file_name)));
    }

    let pack_result = (|| -> Result<(), String> {
        let file = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("创建 .bc 文件失败: {}", e))?;
        let mut zip = zip::ZipWriter::new(file);
        let options = FileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .compression_level(Some(6));

        // 递归添加工作目录中的所有文件
        fn add_dir_to_zip(
            zip: &mut zip::ZipWriter<std::fs::File>,
            base: &std::path::Path,
            current: &std::path::Path,
            options: zip::write::FileOptions,
        ) -> Result<(), String> {
            let entries = std::fs::read_dir(current)
                .map_err(|e| format!("读取目录失败: {}", e))?;

            for entry in entries.flatten() {
                let path = entry.path();
                let name = path
                    .strip_prefix(base)
                    .map_err(|e| format!("路径错误: {}", e))?
                    .to_string_lossy()
                    .replace('\\', "/");

                if path.is_dir() {
                    // 跳过隐藏目录和 __pycache__
                    let dir_name = entry.file_name().to_string_lossy().to_string();
                    if dir_name.starts_with('.') || dir_name == "__pycache__" {
                        continue;
                    }
                    add_dir_to_zip(zip, base, &path, options)?;
                } else {
                    // 跳过隐藏文件和临时文件
                    let file_name = entry.file_name().to_string_lossy().to_string();
                    if file_name.starts_with('.') || file_name == ".temp_run.py" {
                        continue;
                    }

                    let mut f = std::fs::File::open(&path)
                        .map_err(|e| format!("打开文件失败 {}: {}", path.display(), e))?;
                    let mut buffer = Vec::new();
                    f.read_to_end(&mut buffer)
                        .map_err(|e| format!("读取文件失败: {}", e))?;

                    zip.start_file(&name, options)
                        .map_err(|e| format!("创建 zip 条目失败: {}", e))?;
                    zip.write_all(&buffer)
                        .map_err(|e| format!("写入 zip 失败: {}", e))?;
                }
            }
            Ok(())
        }

        add_dir_to_zip(&mut zip, workspace, workspace, options)?;
        let file = zip
            .finish()
            .map_err(|e| format!("完成 zip 写入失败: {}", e))?;
        // 尽量把数据刷到磁盘再替换正式文件，避免掉电后留下一个大小正常但内容损坏的 .bc
        let _ = file.sync_all();
        Ok(())
    })();

    if let Err(e) = pack_result {
        remove_path_retry(&tmp_path);
        return Err(e);
    }

    // 临时文件与目标在同一目录，rename 就是原子替换（macOS / Windows 均可覆盖文件）。
    // 失败时保留旧 .bc 并明确报错；不能退回 fs::write 直接截断旧文件，
    // 否则改写途中崩溃 / 断电仍可能留下半个项目包。
    if let Err(e) = std::fs::rename(&tmp_path, output) {
        remove_path_retry(&tmp_path);
        return Err(format!("替换项目包失败（原文件已保留）：{}", e));
    }

    Ok(())
}

/// 把 .bc 里的项目条目解压到 staging 目录，返回成功写出的文件数。
/// 任何一个条目失败都直接返回错误：调用方据此保留旧工作区，绝不半途替换。
fn extract_project_entries(
    archive: &mut zip::ZipArchive<Cursor<Vec<u8>>>,
    staging: &Path,
) -> Result<usize, String> {
    let mut extracted = 0usize;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("读取 .bc 条目失败: {}", e))?;
        let raw_name = entry.name().replace('\\', "/");
        let rel_name = raw_name.trim_start_matches("./");
        // 旧版项目把代码放在根目录，这类散装 .py 统一收进 code/ 保留下来
        let is_root_py = !rel_name.contains('/') && rel_name.ends_with(".py");
        let allowed = rel_name.starts_with("code/") || rel_name.starts_with("assets/");
        if !allowed && !is_root_py {
            continue;
        }

        // enclosed_name 会拒绝 .. 之类的越权路径；出现非法路径说明包已损坏，
        // 继续解压只会得到残缺项目，直接中止并保留旧工作区。
        let rel_path = match entry.enclosed_name() {
            Some(p) => p.to_path_buf(),
            None => return Err(format!("项目包里含有非法路径，已中止：{}", rel_name)),
        };
        let out_path = if is_root_py {
            staging.join("code").join(rel_path)
        } else {
            staging.join(rel_path)
        };

        if entry.is_dir() || rel_name.ends_with('/') {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| format!("创建目录失败 {}: {}", out_path.display(), e))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
        }
        let mut out_file = std::fs::File::create(&out_path)
            .map_err(|e| format!("解压 .bc 文件失败 {}: {}", out_path.display(), e))?;
        std::io::copy(&mut entry, &mut out_file)
            .map_err(|e| format!("解压 .bc 文件失败 {}: {}", out_path.display(), e))?;
        extracted += 1;
    }

    Ok(extracted)
}

#[tauri::command]
pub(crate) fn unpack_bingo(bingo_path: String, target_dir: String) -> Result<(), String> {
    let data =
        std::fs::read(&bingo_path).map_err(|e| format!("读取 .bc 文件失败: {}", e))?;
    let mut archive = zip::ZipArchive::new(Cursor::new(data))
        .map_err(|e| format!("解析 .bc 文件失败: {}", e))?;

    let target = std::path::Path::new(&target_dir);
    let parent = target
        .parent()
        .ok_or_else(|| "目标目录无效".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {}", e))?;

    // 打开项目 = 用 .bc 内容整体替换工作目录（所有项目共用同一个工作目录）。
    //
    // 关键：先完整解压到隐藏的临时目录，确认全部成功后再整体替换。
    // 旧实现是「先清空工作区、再逐条解压」——Windows 上旧进程 / 杀毒软件 /
    // 正在预览的音频或图片短暂占用文件时，解压可能中途失败，工作区就只剩半个项目：
    // 资源面板还显示着旧卡片，运行游戏却提示找不到角色 / 地图。
    let staging = temp_sibling(target, "incoming")?;
    remove_path_retry(&staging);
    std::fs::create_dir_all(&staging)
        .map_err(|e| format!("创建临时目录失败: {}", e))?;

    let extracted = match extract_project_entries(&mut archive, &staging) {
        Ok(n) => n,
        Err(e) => {
            remove_path_retry(&staging);
            return Err(e);
        }
    };
    if extracted == 0 {
        remove_path_retry(&staging);
        return Err("项目包里没有 code/ 或 assets/ 文件，无法打开（文件可能已损坏）".to_string());
    }

    // 旧工作区先整体改名备份：改名失败（文件被占用）时旧数据完全保留，
    // 并明确报错让用户重试，而不是悄悄清空后留下半个项目。
    let backup = temp_sibling(target, "backup")?;
    remove_path_retry(&backup);
    let had_old = target.exists();
    if had_old {
        if let Err(e) = rename_retry(target, &backup) {
            remove_path_retry(&staging);
            return Err(format!(
                "当前项目文件正被其它程序占用，无法替换（请关闭正在运行的游戏或稍后重试）：{}",
                e
            ));
        }
    }

    if let Err(e) = rename_retry(&staging, target) {
        // 替换失败：把旧工作区放回去，保证用户至少还能继续用当前项目
        if had_old {
            if let Err(restore_err) = rename_retry(&backup, target) {
                // 回滚也失败时绝不能删除备份 / staging；明确给出旧数据所在位置，
                // 避免界面只报一句“失败”，用户却不知道原工作区去了哪里。
                return Err(format!(
                    "替换项目目录失败：{}；恢复原工作区也失败：{}。原工作区仍完整保留在 {}，请不要删除该目录。",
                    e,
                    restore_err,
                    backup.display()
                ));
            }
        }
        remove_path_retry(&staging);
        return Err(format!("替换项目目录失败：{}", e));
    }

    // 旧工作区备份删除失败不影响使用（下次启动 init_default_project 会清理残留）
    if had_old {
        let _ = remove_path_retry_result(&backup);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bingo_pack_test_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path, content: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    #[test]
    fn pack_unpack_roundtrip_keeps_chinese_assets() {
        let workspace = fresh_dir("roundtrip_ws");
        write(
            &workspace.join("assets/sprites/粑粑人/manifest.json"),
            br#"{"format":"bsf","frames":[]}"#,
        );
        write(&workspace.join("assets/sprites/粑粑人/sheet.png"), b"png-data");
        write(&workspace.join("assets/maps/地图1/map.json"), b"{\"width\":640}");
        write(&workspace.join("assets/maps/地图1/images/图块.png"), b"tile");
        write(&workspace.join("code/游戏脚本_1.py"), "Sprite('粑粑人')".as_bytes());
        write(
            &workspace.join("code/bingo_project.json"),
            r#"{"files":["游戏脚本_1.py"]}"#.as_bytes(),
        );

        let out_dir = fresh_dir("roundtrip_out");
        let bingo = out_dir.join("测试项目.bc");
        pack_bingo(
            workspace.to_string_lossy().to_string(),
            bingo.to_string_lossy().to_string(),
        )
        .unwrap();
        // 再保存一次到同一路径：覆盖已有 .bc 也必须成功，并包含最新代码
        write(
            &workspace.join("code/游戏脚本_1.py"),
            "Sprite('粑粑人')\nload_map('地图1')".as_bytes(),
        );
        pack_bingo(
            workspace.to_string_lossy().to_string(),
            bingo.to_string_lossy().to_string(),
        )
        .unwrap();

        // 目标目录里放一个「旧项目」文件，验证会被整体替换
        let target = fresh_dir("roundtrip_target");
        write(&target.join("assets/sprites/旧角色/sheet.png"), b"old");

        unpack_bingo(
            bingo.to_string_lossy().to_string(),
            target.to_string_lossy().to_string(),
        )
        .unwrap();

        assert_eq!(
            std::fs::read(target.join("assets/sprites/粑粑人/sheet.png")).unwrap(),
            b"png-data"
        );
        assert_eq!(
            std::fs::read(target.join("assets/maps/地图1/images/图块.png")).unwrap(),
            b"tile"
        );
        assert_eq!(
            std::fs::read(target.join("code/游戏脚本_1.py")).unwrap(),
            "Sprite('粑粑人')\nload_map('地图1')".as_bytes()
        );
        assert!(!target.join("assets/sprites/旧角色").exists());

        // 不留临时目录
        let leftovers: Vec<_> = std::fs::read_dir(&out_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn switch_to_old_project_then_back_restores_current_assets() {
        // 复现用户操作：当前项目 A → 打开老项目 B → 再打开 A，A 的角色 / 地图必须完整回来
        let out_dir = fresh_dir("switch_out");
        let target = fresh_dir("switch_target");

        let make_project = |tag: &str, sprite: &str, map: &str| {
            let dir = fresh_dir(tag);
            write(
                &dir.join(format!("assets/sprites/{}/sheet.png", sprite)),
                tag.as_bytes(),
            );
            write(
                &dir.join(format!("assets/maps/{}/map.json", map)),
                tag.as_bytes(),
            );
            write(&dir.join("code/游戏脚本_1.py"), tag.as_bytes());
            dir
        };

        let project_a = make_project("switch_a", "角色1", "地图1");
        let project_b = make_project("switch_b", "旧角色", "旧地图");
        let a_bc = out_dir.join("A.bc");
        let b_bc = out_dir.join("B.bc");
        pack_bingo(
            project_a.to_string_lossy().to_string(),
            a_bc.to_string_lossy().to_string(),
        )
        .unwrap();
        pack_bingo(
            project_b.to_string_lossy().to_string(),
            b_bc.to_string_lossy().to_string(),
        )
        .unwrap();

        // 多轮来回切换，覆盖「A → B → A → B」反复操作，而不是只验证单次解压
        for round in 0..8 {
            unpack_bingo(
                b_bc.to_string_lossy().to_string(),
                target.to_string_lossy().to_string(),
            )
            .unwrap();
            assert_eq!(
                std::fs::read(target.join("assets/sprites/旧角色/sheet.png")).unwrap(),
                b"switch_b"
            );
            assert!(!target.join("assets/sprites/角色1").exists());

            unpack_bingo(
                a_bc.to_string_lossy().to_string(),
                target.to_string_lossy().to_string(),
            )
            .unwrap();
            assert_eq!(
                std::fs::read(target.join("assets/sprites/角色1/sheet.png")).unwrap(),
                b"switch_a"
            );
            assert_eq!(
                std::fs::read(target.join("assets/maps/地图1/map.json")).unwrap(),
                b"switch_a"
            );
            // B 的素材不能残留（否则引擎 / 资源面板会混入上一个项目的内容）
            assert!(!target.join("assets/sprites/旧角色").exists());
            assert!(!target.join("assets/maps/旧地图").exists(), "第 {} 轮切换后残留旧地图", round);
        }

        // 所有临时 staging / backup 都已清掉
        let target_name = target.file_name().unwrap().to_string_lossy().to_string();
        let leftovers: Vec<_> = std::fs::read_dir(target.parent().unwrap())
            .unwrap()
            .flatten()
            .filter(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                name.starts_with(&format!(".{}.", target_name))
            })
            .collect();
        assert!(leftovers.is_empty(), "切换后残留临时目录: {:?}", leftovers);
    }

    #[cfg(unix)]
    #[test]
    fn failed_pack_preserves_previous_bingo_file() {
        use std::os::unix::fs::symlink;

        let workspace = fresh_dir("pack_fail_ws");
        write(&workspace.join("code/游戏脚本_1.py"), b"print('ok')");
        // dangling symlink 会在打包读取文件时必然失败，用来模拟素材被占用 / 损坏
        std::fs::create_dir_all(workspace.join("assets")).unwrap();
        symlink("missing-target.png", workspace.join("assets/broken.png")).unwrap();

        let out_dir = fresh_dir("pack_fail_out");
        let bingo = out_dir.join("项目.bc");
        write(&bingo, b"previous-complete-project");

        let err = pack_bingo(
            workspace.to_string_lossy().to_string(),
            bingo.to_string_lossy().to_string(),
        )
        .unwrap_err();
        assert!(!err.is_empty());
        // 打包失败只能保留旧包，不能把旧包截断，也不能留下临时文件
        assert_eq!(std::fs::read(&bingo).unwrap(), b"previous-complete-project");
        let leftovers: Vec<_> = std::fs::read_dir(&out_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn failed_unpack_keeps_old_workspace_intact() {
        // 手工构造一个含越权路径的坏包：解压阶段必然报错
        let out_dir = fresh_dir("bad_out");
        let bingo = out_dir.join("坏项目.bc");
        {
            use std::io::Write;
            let file = std::fs::File::create(&bingo).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::FileOptions::default();
            zip.start_file("assets/../../evil.png", options).unwrap();
            zip.write_all(b"evil").unwrap();
            zip.finish().unwrap();
        }

        let target = fresh_dir("bad_target");
        write(&target.join("assets/sprites/当前角色/sheet.png"), b"keep-me");

        let err = unpack_bingo(
            bingo.to_string_lossy().to_string(),
            target.to_string_lossy().to_string(),
        )
        .unwrap_err();
        assert!(!err.is_empty());

        // 旧工作区必须原封不动，不能被清空
        assert_eq!(
            std::fs::read(target.join("assets/sprites/当前角色/sheet.png")).unwrap(),
            b"keep-me"
        );
        // 不留下临时目录
        let leftovers: Vec<_> = std::fs::read_dir(&out_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
            .collect();
        assert!(leftovers.is_empty());
    }
}
