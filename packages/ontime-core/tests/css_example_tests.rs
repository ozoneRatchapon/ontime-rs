//! "Load example CSS" in the CSS override editor: upstream's client asks for
//! `GET /data/assets/css/example`, which no server answered (plan 024).

use ontime_core::api::{handle, ApiRequest, HttpMethod};
use ontime_core::project::Project;
use serde_json::Value;

const NOW: i64 = 1_800_000_000_000;

fn get(project: &mut Project, path: &str) -> (u16, String) {
    let request = ApiRequest {
        method: HttpMethod::Get,
        path: path.into(),
        body: Value::Null,
        token: None,
        master_token: None,
        room_is_new: false,
        member: None,
    };
    let response = handle(project, &request, NOW);
    (response.status, response.text.unwrap_or_default())
}

#[test]
fn the_example_is_served_as_css() {
    let mut project = Project::default();
    let (status, css) = get(&mut project, "/data/assets/css/example");
    assert_eq!(status, 200);
    assert!(css.contains(":root {"), "{css}");
    assert!(css.contains("--background-color-override"));
    assert!(css.contains("--timer-color-override"));
}

#[test]
fn reading_the_example_keeps_the_room_stylesheet() {
    let mut project = Project {
        css_override: "body { color: red; }".into(),
        ..Project::default()
    };
    get(&mut project, "/data/assets/css/example");
    assert_eq!(project.css_override, "body { color: red; }");
    let (status, css) = get(&mut project, "/data/assets/css");
    assert_eq!((status, css.as_str()), (200, "body { color: red; }"));
}

#[test]
fn the_example_matches_upstreams_bundled_stylesheet() {
    // the copy must not drift from what upstream's server writes on restore
    let bundled = include_str!("../../../apps/server/src/bundle/bundledCss.ts");
    let start = bundled.find('`').unwrap() + 1;
    let end = bundled.rfind('`').unwrap();
    let upstream = bundled[start..end].trim();
    let (_, css) = get(&mut Project::default(), "/data/assets/css/example");
    assert!(
        css.trim_end().ends_with(upstream),
        "the example has drifted from bundledCss.ts"
    );
}
