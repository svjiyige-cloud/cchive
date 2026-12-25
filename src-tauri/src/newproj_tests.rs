//! newproj 解析口径单测：与 p 的 naming.ts 逐条对齐
//! （列表前缀剥离、成对引号、JSON 数组容错、kebab 校验、去重上限）

use super::{is_kebab, parse_names, strip_list_prefix};

#[test]
fn kebab_rules() {
    assert!(is_kebab("blog"));
    assert!(is_kebab("blog2"));
    assert!(is_kebab("my-rss-reader"));
    assert!(!is_kebab("Blog")); // 大写
    assert!(!is_kebab("2blog")); // 数字开头
    assert!(!is_kebab("-blog")); // 连字符开头
    assert!(!is_kebab("blog_2")); // 下划线
    assert!(!is_kebab("博客")); // 非 ASCII
    assert!(!is_kebab("")); // 空
    assert!(!is_kebab("a/b")); // 路径分隔符（防穿越的兜底）
}

#[test]
fn list_prefix_stripping() {
    assert_eq!(strip_list_prefix("1. blog"), "blog");
    assert_eq!(strip_list_prefix("2) rss-reader"), "rss-reader");
    assert_eq!(strip_list_prefix("3、聚合器"), "聚合器");
    assert_eq!(strip_list_prefix("- blog"), "blog");
    assert_eq!(strip_list_prefix("* blog"), "blog");
    assert_eq!(strip_list_prefix("> blog"), "blog");
    // bullet 后无空白：不是列表，整体保留（防误剥 "-bot" 这类合法名）
    assert_eq!(strip_list_prefix("-bot"), "-bot");
}

#[test]
fn parse_plain_lines() {
    let raw = "blog\nrss-reader\nrss-reader\n聚合器\nBlog\n\n```bash\necho hi\n```\nfeed-hub";
    let names = parse_names(raw, 5);
    assert_eq!(names, vec!["blog", "rss-reader", "feed-hub"]);
}

#[test]
fn parse_quoted_and_numbered() {
    let raw = "1. `blog`\n2. \"rss-reader\"\n3. 「聚合」";
    let names = parse_names(raw, 5);
    assert_eq!(names, vec!["blog", "rss-reader"]);
}

#[test]
fn parse_json_array_fallback() {
    let raw = r#"["blog", "rss reader", "feed-hub"]"#;
    let names = parse_names(raw, 5);
    // 空格非法的项被滤掉，合法项保留
    assert_eq!(names, vec!["blog", "feed-hub"]);
}

#[test]
fn parse_respects_max() {
    let raw = "a\nb\nc\nd\ne\nf";
    assert_eq!(parse_names(raw, 3).len(), 3);
    assert_eq!(parse_names(raw, 5).len(), 5);
}
