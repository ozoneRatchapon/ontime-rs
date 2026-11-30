//! Plan 017, 2b: how often a room wakes, by who is listening. Screens that count
//! the timer and the offset themselves need only a safety net; anything else
//! keeps the configured heartbeat.

use ontime_core::api::{next_wake_in, Listeners, ENGINE_HEARTBEAT_MS};
use ontime_core::aux_timer::AuxCommand;
use ontime_core::project::Project;
use ontime_core::runtime::Command;
use serde_json::json;

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
/// A day well away from the epoch, at a time of day.
const DAY: i64 = 20_000 * 24 * HOUR;
const START: i64 = DAY + 10 * HOUR;

/// A room playing its first event, which has no end action.
fn playing() -> Project {
    let mut project = Project::default();
    let rundown = project.current().cloned().unwrap();
    project.runtime.apply(Command::Start, &rundown, START, 0);
    project
}

#[test]
fn who_is_listening_is_read_safely() {
    assert_eq!(Listeners::of(false, true), Listeners::None);
    assert_eq!(Listeners::of(false, false), Listeners::None);
    assert_eq!(Listeners::of(true, true), Listeners::Engine);
    // anyone who did not say it counts by itself is counted for
    assert_eq!(Listeners::of(true, false), Listeners::Ticks);
}

#[test]
fn screens_that_count_themselves_get_only_the_safety_net() {
    let project = playing();
    assert_eq!(
        next_wake_in(&project, START, Listeners::Ticks),
        Some(project.heartbeat_ms)
    );
    assert_eq!(
        next_wake_in(&project, START, Listeners::Engine),
        Some(ENGINE_HEARTBEAT_MS)
    );
    assert_eq!(next_wake_in(&project, START, Listeners::None), None);
}

#[test]
fn a_pause_counted_by_the_screens_also_waits_a_minute() {
    let mut project = playing();
    let rundown = project.current().cloned().unwrap();
    project
        .runtime
        .apply(Command::Pause, &rundown, START + MINUTE, 0);
    assert_eq!(
        next_wake_in(&project, START + MINUTE, Listeners::Engine),
        Some(ENGINE_HEARTBEAT_MS)
    );
}

#[test]
fn the_end_of_an_event_still_wakes_on_time() {
    let mut project = Project::default();
    let rundown_id = project.loaded.clone();
    let first = project.current().unwrap().flat_order[0].clone();
    project
        .get_mut(&rundown_id)
        .unwrap()
        .edit_entry(
            &first,
            &json!({ "endAction": "play-next", "duration": 30_000 }),
        )
        .unwrap();
    let rundown = project.current().cloned().unwrap();
    project
        .runtime
        .apply(Command::StartId(first), &rundown, START, 0);

    // the end action is due in 30 s, sooner than the safety net
    let wake = next_wake_in(&project, START, Listeners::Engine).unwrap();
    assert!(wake <= 30_000, "woke in {wake} ms, after the event's end");
}

#[test]
fn aux_timers_keep_the_configured_beat() {
    // the browser does not count them
    let mut project = playing();
    project.aux_timers.run(1, AuxCommand::Start, START, "");
    assert_eq!(
        next_wake_in(&project, START, Listeners::Engine),
        Some(project.heartbeat_ms)
    );
}

#[test]
fn a_slower_configured_beat_is_kept_and_zero_stays_off() {
    let mut project = playing();
    project.heartbeat_ms = 90_000;
    assert_eq!(
        next_wake_in(&project, START, Listeners::Engine),
        Some(90_000)
    );
    project.heartbeat_ms = 0;
    assert_eq!(next_wake_in(&project, START, Listeners::Engine), None);
}
