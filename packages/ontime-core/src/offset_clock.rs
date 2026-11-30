//! The `offset` block of `runtime-data` as a function of time (plan 017, 2a).
//!
//! Between two packets the offset moves for only two reasons: the loaded event
//! runs into overtime, or a pause goes on. Everything else it depends on
//! changes only with a command, and every command sends a packet. So the
//! server sends the fixed parts once ([`OffsetClock`]) and the browser's wasm
//! engine computes the block for every frame, with the same function the
//! server uses for its own packet. The two cannot disagree.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::offset::{
    expected_start, runtime_offset, ExpectedStartInputs, OffsetInputs, OffsetMode,
};
use crate::runtime::{days_between, Playback, TimerInputs};

/// The parts of a run's offset that only a command can change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOffset {
    /// Time of day the loaded event actually started.
    pub started_at: i64,
    pub start_day_offset: i64,
    pub started_day: i64,
    pub event_time_start: i64,
    pub event_day_offset: i64,
    pub added_time: i64,
    /// Pauses already over, in this event.
    pub paused_total: i64,
    /// Epoch milliseconds the pause under way began, if one is.
    pub paused_at: Option<i64>,
    pub count_to_end: bool,
    pub planned_start: i64,
    /// Time of day the run began.
    pub actual_start: i64,
}

/// An event ahead whose expected start or end is shown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedTarget {
    pub time_start: i64,
    pub day_offset: i64,
    pub delay: i64,
    pub total_gap: i64,
    pub is_linked_to_loaded: bool,
    pub actual_start: Option<i64>,
    pub planned_start: Option<i64>,
    /// Added to the expected start: the event's duration for an end, 0 for a start.
    pub span: i64,
}

/// Which day the run is on, counted so that it moves on at local midnight.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDay {
    /// Epoch milliseconds the run began.
    pub began: i64,
    /// The day it began on, relative to the rundown's planned start.
    pub start_day_offset: i64,
}

impl RunDay {
    /// The day the run is on at `now`: the day it began, plus each midnight since.
    pub fn at(&self, now: i64, tz_offset: i64) -> i64 {
        self.start_day_offset + days_between(self.began, now, tz_offset)
    }
}

/// Everything needed to compute the `offset` block at any moment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffsetClock {
    /// `None` until a run is under way, when the offset is 0.
    pub run: Option<RunOffset>,
    /// `None` until a run has begun.
    pub day: Option<RunDay>,
    pub tz_offset: i64,
    pub mode: OffsetMode,
    pub flag_start: Option<ExpectedTarget>,
    pub group_end: Option<ExpectedTarget>,
    pub rundown_end: Option<ExpectedTarget>,
}

impl OffsetClock {
    /// `(absolute, relative)` at `now`, given the loaded event's timer.
    pub fn offsets(&self, timer: &TimerInputs, now: i64) -> (i64, i64) {
        let Some(run) = &self.run else {
            return (0, 0);
        };
        // a pause still running adds to the earlier ones
        let paused_for = run.paused_total
            + match (timer.playback, run.paused_at) {
                (Playback::Pause, Some(paused_at)) => now - paused_at,
                _ => 0,
            };
        runtime_offset(&OffsetInputs {
            started_at: run.started_at,
            start_day_offset: run.start_day_offset,
            started_day: run.started_day,
            event_time_start: run.event_time_start,
            event_day_offset: run.event_day_offset,
            current: timer.current(now).unwrap_or(0),
            added_time: run.added_time,
            paused_for,
            count_to_end: run.count_to_end,
            planned_start: run.planned_start,
            actual_start: run.actual_start,
        })
    }

    /// `rundown.currentDay` at `now`; `None` until a run has begun.
    pub fn current_day(&self, now: i64) -> Option<i64> {
        self.day.map(|d| d.at(now, self.tz_offset))
    }

    /// The client's `offset` block at `now`.
    pub fn block(&self, timer: &TimerInputs, now: i64) -> Value {
        let (absolute, relative) = self.offsets(timer, now);
        let offset = match self.mode {
            OffsetMode::Absolute => absolute,
            OffsetMode::Relative => relative,
        };
        let current_day = self.current_day(now).unwrap_or(0);
        let expected = |target: &Option<ExpectedTarget>| {
            target
                .as_ref()
                .map(|t| t.at(offset, self.mode, current_day))
        };
        json!({
            "absolute": absolute,
            "relative": relative,
            "mode": self.mode,
            "expectedFlagStart": expected(&self.flag_start),
            "expectedGroupEnd": expected(&self.group_end),
            "expectedRundownEnd": expected(&self.rundown_end),
        })
    }

    /// Whether the block can change between packets, so a caller knows
    /// whether recomputing it is worth anything.
    pub fn moves(&self, timer: &TimerInputs) -> bool {
        self.run.is_some()
            && matches!(
                timer.playback,
                Playback::Play | Playback::Pause | Playback::Roll
            )
    }
}

impl ExpectedTarget {
    fn at(&self, offset: i64, mode: OffsetMode, current_day: i64) -> i64 {
        expected_start(&ExpectedStartInputs {
            time_start: self.time_start,
            day_offset: self.day_offset,
            delay: self.delay,
            current_day,
            total_gap: self.total_gap,
            is_linked_to_loaded: self.is_linked_to_loaded,
            offset,
            mode,
            actual_start: self.actual_start,
            planned_start: self.planned_start,
        }) + self.span
    }
}
