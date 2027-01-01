// The recruiting switches (recruitment_windows.track) and which of them each form goes by:
// the one place that says so. What the applicant's page shows, taking an application (checked
// again inside its INSERT), the form editor's lock and changing a switch all read it here; the
// recruiting screen's labels (its WINDOW_LABEL) are checked against it by a test.
//
// A window is not a selection track: both player forms have a window of their own
// (migrations-members/0024), and their applications are still evaluated and selected on the
// one 'player' track (FORM_TRACK in definition.js, selection_tracks). 'player' is the window
// of the new player form. Taking a form in by hand (staff) goes by no window.

/** Every switch, in the order the recruiting screen shows them. */
export const WINDOWS = Object.freeze(["player", "returning_player", "pr", "club", "match"]);

const MANAGER = Object.freeze(["pr", "club", "match"]); // open while one of the teams is
const FORM_WINDOWS = Object.freeze({
	new_player: Object.freeze(["player"]),
	returning_player: Object.freeze(["returning_player"]),
	new_manager: MANAGER,
	returning_manager: MANAGER,
});

/** The switches one form goes by: it takes applications while any of them is open. None for an unknown form. */
export const formWindows = (form) => (Object.hasOwn(FORM_WINDOWS, form) ? FORM_WINDOWS[form] : []);

/** "open", "scheduled", "closed" or "paused" for one form. A switch that isn't there counts as closed. */
export function windowState(form, status = {}) {
	if (status.paused) return "paused";
	const states = formWindows(form).map((w) => status[w]);
	if (states.includes("open")) return "open";
	return states.includes("scheduled") ? "scheduled" : "closed";
}
