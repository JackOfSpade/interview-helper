// Holds the app open while it saves on the way out.

/**
 * `run` saves what must be saved and then ends the app with `app.exit`, which asks nothing.
 * Every other quit is held, including a second one while `run` is still working: Electron
 * would otherwise close the windows and end the process in the middle of the save.
 */
export function createQuitGate(run) {
  let quitting = false;
  return Object.freeze({
    get quitting() { return quitting; },
    beforeQuit(event) {
      event.preventDefault();
      if (quitting) return;
      quitting = true;
      run();
    },
  });
}
