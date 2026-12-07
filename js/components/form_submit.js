// form_submit.js - Submit wiring shared by the account forms.

/**
 * Run `handler` when `form` is submitted: its submit button, Enter in a
 * field, or a phone keyboard's Go key. The browser never navigates. Submits
 * are ignored while `button` is disabled (form not valid yet, or a submit is
 * already running), and repeats are dropped until the handler settles.
 *
 * Forms using this need `novalidate`: the screens show their own validation,
 * and native constraint bubbles would reject username-style sign-ins in
 * type="email" fields.
 *
 * @param {HTMLFormElement} form
 * @param {HTMLButtonElement} button
 * @param {(e: SubmitEvent) => unknown} handler
 */
export function onFormSubmit(form, button, handler) {
  let inFlight = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (inFlight || button.disabled) return;
    inFlight = true;
    try {
      await handler(e);
    } finally {
      inFlight = false;
    }
  });
}
