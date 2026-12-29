// Exercise the actual keyboard, prompt and approval controls, including dismissal.
const assert = require('node:assert/strict');

module.exports = async function answerDecision(page, action, reason) {
  const modal = page.getByRole('alertdialog').and(page.locator('dialog.erp-decision[open]'));
  await modal.waitFor();
  const message = await modal.locator('p').innerText();
  assert.ok(message.trim());
  if (reason !== undefined) await modal.getByRole('textbox').fill(reason);
  if (action === 'escape') await page.keyboard.press('Escape');
  else {
    assert(['accept', 'cancel'].includes(action));
    await modal.getByRole('button', {name: action === 'accept' ? /^(OK|Aceptar)$/ : /^(Cancel|Cancelar)$/}).click();
  }
  await modal.waitFor({state:'detached'});
  return message;
};
