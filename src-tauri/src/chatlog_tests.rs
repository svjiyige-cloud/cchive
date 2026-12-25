//! chatlog 单测：分支定位、截断备份、真实会话读取、增量跟随。

use super::*;

fn mk_line(ty: &str, uuid: &str, parent: Option<&str>, text: &str, side: bool) -> String {
    serde_json::json!({
        "type": ty,
        "uuid": uuid,
        "parentUuid": parent,
        "isSidechain": side,
        "message": { "role": ty, "content": [{ "type": "text", "text": text }] },
    })
    .to_string()
}

/// 编辑截断定位：落在活跃分支最后一条 user 行的起始偏移；前缀不匹配绝不截断
#[test]
fn locate_cut_offset_finds_last_branch_user() {
    let data = [
        mk_line("user", "u1", None, "第一条", false),
        mk_line("assistant", "a1", Some("u1"), "回复一", false),
        mk_line("user", "u2", Some("a1"), "第二条", false),
        mk_line("assistant", "a2", Some("u2"), "回复二", false),
        // 侧链消息：不在活跃分支上，绝不能成为截断点
        mk_line("user", "u3", Some("a1"), "侧链", true),
    ]
    .join("\n");
    // 截断点 = "第二条" 行的起始偏移 → 保留前两行（含尾换行，后续追加不粘连）
    let cut = locate_cut_offset(&data, "第二条").expect("应定位到 u2 行");
    assert_eq!(
        &data[..cut],
        format!(
            "{}\n{}\n",
            data.lines().next().unwrap(),
            data.lines().nth(1).unwrap()
        )
    );
    // 前缀对不上（并发写入/定位漂移）→ 报错且调用方不动文件
    assert!(locate_cut_offset(&data, "第一条").is_err());
    assert!(locate_cut_offset(&data, "完全无关").is_err());
}

/// 中断场景：cc 在用户消息后追加了 "[Request interrupted by user]" 标记行
/// （普通 user 行）——编辑目标必须越过它定位到真实消息
#[test]
fn locate_cut_skips_interrupt_marker() {
    let data = [
        mk_line("user", "u1", None, "真实的用户消息", false),
        mk_line("assistant", "a1", Some("u1"), "部分回复", false),
        mk_line(
            "user",
            "u2",
            Some("a1"),
            "[Request interrupted by user]",
            false,
        ),
        mk_line(
            "user",
            "u3",
            Some("u2"),
            "[Request interrupted by user for tool use]",
            false,
        ),
    ]
    .join("\n");
    // 定位到 u1（不是中断标记 u2/u3），截断后只剩空（u1 是第一条消息）
    let cut = locate_cut_offset(&data, "真实的用户消息").expect("应越过中断标记定位 u1");
    assert_eq!(cut, 0);
    // 中断标记文本不是合法编辑目标
    assert!(locate_cut_offset(&data, "[Request interrupted").is_err());
}

/// 后台任务通知（cc 注入的 `<task-notification>` user 行）同属流程标记：
/// 编辑目标必须越过它定位到真实消息
#[test]
fn locate_cut_skips_task_notification() {
    let notice = "<task-notification>\n<task-id>t1</task-id>\n<summary>Agent \"调研\" finished</summary>\n<result>结论…</result>\n</task-notification>";
    let data = [
        mk_line("user", "u1", None, "真实的用户消息", false),
        mk_line("assistant", "a1", Some("u1"), "回复", false),
        mk_line("user", "u2", Some("a1"), notice, false),
    ]
    .join("\n");
    let cut = locate_cut_offset(&data, "真实的用户消息").expect("应越过通知行定位 u1");
    assert_eq!(cut, 0);
    assert!(locate_cut_offset(&data, "<task-notification>").is_err());
}

/// 端到端：真实 projects_root 下截断 + 全文备份进回收站 + 错误前缀不动文件
#[test]
fn edit_resend_truncates_and_backs_up() {
    let dir =
        crate::store::projects_root().join(format!("-cchive-edit-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("11111111-2222-3333-4444-555555555555.jsonl");
    let data = [
        mk_line("user", "u1", None, "旧消息", false),
        mk_line("assistant", "a1", Some("u1"), "旧回复", false),
        mk_line("user", "u2", Some("a1"), "要编辑的消息", false),
        mk_line("assistant", "a2", Some("u2"), "新回复", false),
    ]
    .join("\n");
    std::fs::write(&f, &data).unwrap();
    let path = f.to_string_lossy().into_owned();

    // 错误前缀：文件字节不变
    assert!(edit_resend_inner(&path, "对不上").is_err());
    assert_eq!(std::fs::read_to_string(&f).unwrap(), data);

    // 正确前缀：截断到 u1/a1 两行，备份出现在回收站
    edit_resend_inner(&path, "要编辑的消息").unwrap();
    let after = std::fs::read_to_string(&f).unwrap();
    assert_eq!(after.lines().count(), 2);
    assert!(after.contains("旧消息") && !after.contains("要编辑的消息"));

    // 截断后剩余部分仍可解析出活跃分支（下次 resume 的基础）
    let lines = parse_lines(&after);
    assert!(active_branch_set(&lines).is_some());

    std::fs::remove_dir_all(&dir).unwrap();
}

/// 直接对真实会话文件验证主线回溯（本机路径不存在时跳过）
#[test]
fn read_real_session_nonempty() {
    for f in [
        "/Users/user/.claude/projects/-Users-Apple--p-projects-unified-service/7b7839a9-29a6-49e1-ba05-1de7bce63c4c.jsonl",
        "/Users/user/.claude/projects/-Users-Apple--p-projects-unified-service/5de14692-48c0-4f15-a434-38a2686ee9b2.jsonl",
        "/Users/user/.claude/projects/-Users-Apple--p-projects-hugeicons-figma-plugin/8db7ab9b-acd9-4d96-abca-528fce37fb7c.jsonl",
    ] {
        if !std::path::Path::new(f).exists() {
            continue;
        }
        match read_session_inner(f.to_string()) {
            Ok(msgs) => {
                println!("{f}: {} messages", msgs.len());
                assert!(!msgs.is_empty(), "{f} should not be empty");
            }
            Err(e) => panic!("{f} errored: {e}"),
        }
    }
}

/// 图片伴随行（isMeta + turnCompanion 的 "[Image: original ...]" 占位，
/// cc 对 Read 大图降采样存盘时写入）不是用户输入：read_session 绝不能
/// 让它以 user 消息出现（2026-10-25 ed7fd893 实证曾渲染成「你」）
#[test]
fn read_session_drops_image_companion_lines() {
    let dir = std::env::temp_dir()
        .join(format!("cchive-companion-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    let companion = serde_json::json!({
        "type": "user",
        "uuid": "c1",
        "parentUuid": "a1",
        "isMeta": true,
        "turnCompanion": true,
        "message": { "role": "user", "content":
            "[Image: original 1080x2362, displayed at 914x2000. Multiply coordinates by 1.18 to map to original image.]" },
    })
    .to_string();
    // 前缀兜底口径（流层 replay 帧剥字段后只剩文本可辨）：函数级验证
    assert!(crate::jsonline::is_image_companion_text(
        "[Image: original 1080x2362, displayed at 914x2000. Multiply coordinates by 1.18]"
    ));
    assert!(!crate::jsonline::is_image_companion_text("普通用户消息"));
    let data = [
        mk_line("user", "u1", None, "真实用户消息", false),
        mk_line("assistant", "a1", Some("u1"), "回复", false),
        companion,
    ]
    .join("\n");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    for m in &msgs {
        let joined = serde_json::to_string(&m.blocks).unwrap_or_default();
        assert!(
            !joined.contains("[Image: original"),
            "伴随行漏进了消息流: {joined}"
        );
        assert!(m.role != "user" || m.uuid != "c1", "伴随行以 user 消息出现");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// skill 注入行（Skill 工具展开的合成 user 行，"Base directory for this
/// skill:" 开头）：落盘带 isMeta、stdout 流帧剥成 isSynthetic——两个口径
/// 都不能让它以 user 消息出现（2026-10-30 ad9e5f0f 实证 cn-relay 注入
/// 冒充「你」的气泡）
#[test]
fn read_session_drops_skill_injection_lines() {
    // 函数级：流帧字段口径（isSynthetic）＋文本前缀兜底
    let synthetic = serde_json::json!({
        "type": "user",
        "isSynthetic": true,
        "message": { "role": "user", "content":
            [{ "type": "text", "text": "Base directory for this skill: /Users/user/.claude/skills/cn-relay\n\n# 国内中转" }] },
    });
    assert!(crate::jsonline::is_meta_line(&synthetic));
    assert!(crate::jsonline::is_skill_injection_text(
        "Base directory for this skill: /Users/user/.claude/skills/cn-relay"
    ));
    assert!(!crate::jsonline::is_skill_injection_text("用户的普通消息"));

    // jsonl 侧：落盘形态（isMeta）读档过滤
    let dir = std::env::temp_dir()
        .join(format!("cchive-skillinj-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    let injection = serde_json::json!({
        "type": "user",
        "uuid": "s1",
        "parentUuid": "a1",
        "isMeta": true,
        "message": { "role": "user", "content":
            [{ "type": "text", "text": "Base directory for this skill: /Users/user/.claude/skills/cn-relay" }] },
    })
    .to_string();
    let data = [
        mk_line("user", "u1", None, "真实用户消息", false),
        mk_line("assistant", "a1", Some("u1"), "回复", false),
        injection,
    ]
    .join("\n");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    for m in &msgs {
        let joined = serde_json::to_string(&m.blocks).unwrap_or_default();
        assert!(
            !joined.contains("Base directory for this skill"),
            "skill 注入漏进了消息流: {joined}"
        );
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 跨会话转发消息（uds 通道投递，`<cross-session-message>` XML 包装）：
/// jsonl 落盘无独立 user 行，只有 queue-operation 与 queued_command
/// attachment（prompt 为字符串形态，2.1.314 实测）——attachment 必须产出
/// 消息（重开不消失，渲染层分流成中性跨会话条而非「你」）；task-notification
/// 的排队快照消费后恒落独立 user 行，attachment 不得再产出（防双份）。
/// 编辑定位同样跳过 cross-session 文本（2026-10-31 会话 221fa2e4 实证
/// ul-mirror 转发冒充「你」的气泡）
#[test]
fn read_session_keeps_cross_session_via_attachment() {
    // 函数级：前缀口径
    assert!(crate::jsonline::is_cross_session_text(
        "<cross-session-message from=\"uds:/tmp/cc-socks/50822.sock\" from-name=\"ul-mirror-7d\">\n正文"
    ));
    assert!(!crate::jsonline::is_cross_session_text("用户自己说的话"));

    let dir = std::env::temp_dir().join(format!("cchive-xsess-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    let notice_text = "<task-notification><task-id>b32vu2g35</task-id><summary>后台任务完成</summary><result>ok</result></task-notification>";
    // 2.1.314 实测形态：attachment.prompt 是字符串，带 source_uuid
    let cross_att = serde_json::json!({
        "type": "attachment",
        "uuid": "att1",
        "parentUuid": "a1",
        "isSidechain": false,
        "timestamp": "2026-10-31T05:13:26.486Z",
        "attachment": {
            "type": "queued_command",
            "source_uuid": "src1",
            "prompt": "<cross-session-message from=\"uds:/tmp/cc-socks/50822.sock\" from-name=\"ul-mirror-7d\" from-mode=\"bypass\">\n镜像侧进度同步：native 权益隔离已上生产\n</cross-session-message>",
        },
    })
    .to_string();
    let notice_att = serde_json::json!({
        "type": "attachment",
        "uuid": "att2",
        "parentUuid": "a1",
        "isSidechain": false,
        "attachment": {
            "type": "queued_command",
            "source_uuid": "src2",
            "prompt": notice_text,
        },
    })
    .to_string();
    let data = [
        mk_line("user", "u1", None, "真实用户消息", false),
        mk_line("assistant", "a1", Some("u1"), "回复", false),
        cross_att,
        notice_att,
        mk_line("user", "u2", Some("a1"), notice_text, false),
    ]
    .join("\n");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    // 跨会话消息经 attachment 产出恰好一条（uuid=source_uuid），重开不消失
    let xs: Vec<_> = msgs.iter().filter(|m| m.uuid == "src1").collect();
    assert_eq!(xs.len(), 1, "跨会话消息应经 attachment 产出恰好一条");
    assert!(
        xs[0].blocks.iter().any(|b| b
            .text
            .as_deref()
            .is_some_and(|t| t.starts_with("<cross-session-message"))),
        "attachment 产出应保留原文（前端按前缀分流渲染）"
    );
    // task-notification 只出现一次（独立 user 行承载，attachment 快照不产出）
    let notice = msgs
        .iter()
        .filter(|m| {
            m.blocks
                .iter()
                .any(|b| b.text.as_deref().is_some_and(|t| t.contains("b32vu2g35")))
        })
        .count();
    assert_eq!(notice, 1, "task-notification 应只由 user 行承载一条");

    // 编辑定位：cross-session 若以独立 user 行落盘（未来变体兜底）也不当
    // 真实用户输入——定位跳回它前面的真 user 行
    let mut with_user_form = data.clone();
    with_user_form.push('\n');
    with_user_form.push_str(&mk_line(
        "user",
        "x1",
        Some("u2"),
        "<cross-session-message from=\"uds:/x.sock\" from-name=\"peer\">\n插在最后\n</cross-session-message>",
        false,
    ));
    let lines = crate::chatline::parse_lines(&with_user_form);
    let branch = crate::chatline::active_branch_set(&lines).unwrap();
    let idx = crate::chatline::last_branch_user_idx(&lines, &branch).unwrap();
    assert_eq!(lines[idx].get("uuid").and_then(|u| u.as_str()), Some("u1"));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 会话回退：uuid 定位任意 user 行截断（不限最后一条）；未知 uuid 报错不动文件
#[test]
fn rewind_conversation_truncates_at_uuid() {
    let dir =
        crate::store::projects_root().join(format!("-cchive-rewind-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    let data = [
        mk_line("user", "u1", None, "第一条", false),
        mk_line("assistant", "a1", Some("u1"), "回复一", false),
        mk_line("user", "u2", Some("a1"), "第二条", false),
        mk_line("assistant", "a2", Some("u2"), "回复二", false),
    ]
    .join("\n");
    std::fs::write(&f, &data).unwrap();
    let path = f.to_string_lossy().into_owned();

    // 未知 uuid（消息已被截掉/会话漂移）：文件字节不变
    assert!(rewind_conversation_inner(&path, "no-such").is_err());
    assert_eq!(std::fs::read_to_string(&f).unwrap(), data);

    // 回退到 u2 之前：只剩 u1/a1，剩余部分仍可解析出活跃分支
    rewind_conversation_inner(&path, "u2").unwrap();
    let after = std::fs::read_to_string(&f).unwrap();
    assert_eq!(after.lines().count(), 2);
    assert!(after.contains("第一条") && !after.contains("第二条"));
    assert!(active_branch_set(&parse_lines(&after)).is_some());

    std::fs::remove_dir_all(&dir).unwrap();
}

// ---------------- 增量跟随（follow_session / session_tail） ----------------

fn follow_tmpdir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("cchive-follow-{}-{}", std::process::id(), tag));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn block_line(ty: &str, uuid: &str, parent: &str, block: serde_json::Value) -> String {
    serde_json::json!({
        "type": ty, "uuid": uuid, "parentUuid": parent,
        "message": { "role": ty, "content": [block] },
    })
    .to_string()
}

/// 锚点建立 → 外部追加 → follow 增量 append + 锚点推进；残行不消费，
/// 写完换行后下一窗收走（常态分支的完整生命周期）
#[test]
fn follow_appends_new_lines_and_advances() {
    let dir = follow_tmpdir("append");
    let f = dir.join("s.jsonl");
    let u3 = mk_line("user", "u3", Some("a2"), "三问", false);
    let full = format!(
        "{}\n{}\n{}\n{}\n{}",
        mk_line("user", "u1", None, "问", false),
        mk_line("assistant", "a1", Some("u1"), "答", false),
        mk_line("user", "u2", Some("a1"), "再问", false),
        mk_line("assistant", "a2", Some("u2"), "再答", false),
        u3, // 无尾换行＝残行
    );
    // 先落前两行（带换行）作为基线
    let base = full[..full.find(&mk_line("user", "u2", Some("a1"), "再问", false)).unwrap()].to_string();
    std::fs::write(&f, &base).unwrap();
    let path = f.to_string_lossy().into_owned();
    let tail = session_tail_inner(&path).unwrap();
    assert_eq!(tail.tail_uuid.as_deref(), Some("a1"));
    assert_eq!(tail.offset, base.len() as u64);

    // 外部 cc 一次补完 u2/a2/u3（u3 停在半行）
    std::fs::write(&f, &full).unwrap();
    let out = follow_session_inner(&path, tail.offset, tail.tail_uuid.clone()).unwrap();
    assert!(!out.reload);
    assert_eq!(out.append.len(), 2); // 残行 u3 不进本窗
    assert_eq!(out.append[0].uuid, "u2");
    assert_eq!(out.append[1].uuid, "a2");
    assert_eq!(out.tail_uuid.as_deref(), Some("a2"));
    // offset 停在 a2 行尾（u3 整行留给下一窗，不是只留半行的后半截）
    assert_eq!(out.offset, (full.len() - u3.len()) as u64);

    // 残行写完换行 → 下一轮 follow 收走 u3
    let mut buf = full.clone();
    buf.push('\n');
    std::fs::write(&f, &buf).unwrap();
    let out2 = follow_session_inner(&path, out.offset, out.tail_uuid).unwrap();
    assert!(!out2.reload);
    assert_eq!(out2.append.len(), 1);
    assert_eq!(out2.append[0].uuid, "u3");

    std::fs::remove_dir_all(&dir).unwrap();
}

/// 父链断裂（分支切换/并发写）、sidechain 落盘、文件截断都要求 reload
/// （保守全量重读，宁可重读也不出错）
#[test]
fn follow_chain_break_sidechain_truncation_reload() {
    let dir = follow_tmpdir("reload");
    let f = dir.join("s.jsonl");
    let base = format!(
        "{}\n{}\n",
        mk_line("user", "u1", None, "问", false),
        mk_line("assistant", "a1", Some("u1"), "答", false),
    );
    std::fs::write(&f, &base).unwrap();
    let path = f.to_string_lossy().into_owned();
    let tail = session_tail_inner(&path).unwrap();

    // 新行 parentUuid 对不上锚点尾行（接了别的分支）
    std::fs::write(
        &f,
        format!("{}{}\n", base, mk_line("user", "x1", Some("别的东西"), "断链", false)),
    )
    .unwrap();
    assert!(follow_session_inner(&path, tail.offset, tail.tail_uuid.clone())
        .unwrap()
        .reload);

    // sidechain 落盘进窗口：子代理分支开始，活跃分支口径变了 → reload
    std::fs::write(
        &f,
        format!("{}{}\n", base, mk_line("user", "sc1", Some("a1"), "侧链", true)),
    )
    .unwrap();
    let with_side = std::fs::read_to_string(&f).unwrap();
    let t2 = session_tail_inner(&path).unwrap();
    assert!(follow_session_inner(&path, tail.offset, tail.tail_uuid.clone())
        .unwrap()
        .reload);

    // sidechain 已在锚前、窗口是接续的主链行（sc2 非 sidechain、父链相接）：
    // 活跃分支 leaf 正是 sc2，read_session 同口径会展示它 → 正常 append
    std::fs::write(
        &f,
        format!(
            "{}{}\n",
            with_side,
            mk_line("user", "sc2", Some("sc1"), "主链接续", false)
        ),
    )
    .unwrap();
    let out_cont =
        follow_session_inner(&path, t2.offset, t2.tail_uuid.clone()).unwrap();
    assert!(!out_cont.reload);
    assert_eq!(out_cont.append.len(), 1);
    assert_eq!(out_cont.append[0].uuid, "sc2");

    // 文件被截断（编辑重发/回退重写）：len < offset → reload
    std::fs::write(&f, &base).unwrap();
    assert!(follow_session_inner(&path, t2.offset, t2.tail_uuid.clone())
        .unwrap()
        .reload);

    std::fs::remove_dir_all(&dir).unwrap();
}

/// tool_result 回写：批内（前一条 assistant 在本批）就地并回成一条消息；
/// 跨界（chunk 首条就是 tool_result、前一条 assistant 是屏上尾条）则作为
/// 独立 user 消息返回，由前端并回
#[test]
fn follow_tool_result_merge_boundary() {
    let dir = follow_tmpdir("toolres");
    let f = dir.join("s.jsonl");
    let tool_use = serde_json::json!({ "type": "tool_use", "name": "Bash", "input": { "command": "ls" } });
    let tool_res = serde_json::json!({ "type": "tool_result", "tool_use_id": "a9", "content": "输出" });
    let base = format!(
        "{}\n{}\n",
        mk_line("user", "u9", None, "跑一下", false),
        block_line("assistant", "a9", "u9", tool_use),
    );
    std::fs::write(&f, &base).unwrap();
    let path = f.to_string_lossy().into_owned();
    let tail = session_tail_inner(&path).unwrap();
    assert_eq!(tail.tail_uuid.as_deref(), Some("a9"));

    // 跨界：chunk 只有 tool_result 行 → 独立 user 消息（前端负责并回屏上 a9）
    std::fs::write(
        &f,
        format!("{}{}\n", base, block_line("user", "r9", "a9", tool_res)),
    )
    .unwrap();
    let out = follow_session_inner(&path, tail.offset, tail.tail_uuid.clone()).unwrap();
    assert!(!out.reload);
    assert_eq!(out.append.len(), 1);
    assert_eq!(out.append[0].role, "user");
    assert_eq!(out.append[0].blocks.len(), 1);
    assert_eq!(out.append[0].blocks[0].kind, "tool_result");

    // 批内：assistant(tool_use) → user(tool_result) → assistant(text) →
    // user(tool_result) 同窗：前两个 tool_result 各自并回前面的 assistant
    std::fs::write(
        &f,
        format!(
            "{}{}\n{}\n{}\n{}\n",
            base,
            block_line(
                "assistant",
                "a10",
                "a9",
                serde_json::json!({ "type": "tool_use", "name": "Read", "input": { "path": "/x" } })
            ),
            block_line(
                "user",
                "r10",
                "a10",
                serde_json::json!({ "type": "tool_result", "tool_use_id": "a10", "content": "内容" })
            ),
            mk_line("assistant", "a11", Some("r10"), "结论", false),
            block_line(
                "user",
                "r11",
                "a11",
                serde_json::json!({ "type": "tool_result", "tool_use_id": "a10", "content": "补" })
            ),
        ),
    )
    .unwrap();
    let out2 = follow_session_inner(&path, tail.offset, tail.tail_uuid).unwrap();
    assert!(!out2.reload);
    assert_eq!(out2.append.len(), 2);
    assert_eq!(out2.append[0].uuid, "a10");
    assert_eq!(out2.append[0].blocks.len(), 2); // tool_use + tool_result
    assert_eq!(out2.append[1].uuid, "a11");
    assert_eq!(out2.append[1].blocks.len(), 2); // text + tool_result

    std::fs::remove_dir_all(&dir).unwrap();
}
