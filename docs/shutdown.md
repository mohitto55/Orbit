# Closing Orbit sessions and installing updates

Orbit keeps one terminal runtime per open project. Windows showing the same project share that runtime. Closing one of those windows leaves its terminals running for the remaining windows; closing the last project window ends the runtime.

Closing a terminal tab removes that tab from the saved layout and waits for its shell and child processes to exit. Restarting a tab first ends the old process tree. Closing a project or quitting Orbit preserves the saved tab layout for the next opening, while ending the live processes. Orbit's MCP helper belongs to a terminal generation and exits when that generation ends, even if a CLI still holds the helper's standard input open.

App quit stops reminders and update checks, cancels account probes and project AI checks, closes file watchers, flushes project state, and waits for owned processes. Installation of a downloaded update starts after that cleanup. If cleanup fails, Orbit reports the error and disables installation on that quit.

Process cleanup targets children started by the corresponding Orbit runtime. Other Codex, Claude, and Orca sessions remain outside that runtime's cleanup. The Windows termination check is bounded; an error is reported when a child cannot be confirmed closed within the limit.
