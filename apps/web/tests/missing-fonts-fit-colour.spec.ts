import { resolve } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

function projectFile(name: string): string {
  return resolve(process.cwd(), name);
}

function fixture(name: string): string {
  return projectFile(`fixtures/generated/${name}`);
}

async function openFixture(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Open PDF').setInputFiles(fixture(name));
  await expect(page.getByTestId('pdf-canvas')).toBeVisible();
}

async function selectEditableText(page: Page, name: RegExp): Promise<void> {
  const overlay = page.getByRole('button', { name }).first();
  await overlay.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Edit selected text')).toBeVisible();
}

test('Auto reports an unresolvable overflow truthfully while manual width remains available', async ({ page }) => {
  await openFixture(page, '01-simple-tj.pdf');
  await selectEditableText(page, /Target 01 — Editable/);
  await page.getByLabel('Edit selected text').fill(
    'This deliberately long replacement cannot fit before the protected page edge.',
  );

  const auto = page.getByRole('checkbox', { name: 'Auto' });
  await expect(auto).toBeChecked();
  const fitStatus = page.locator('.fit-status');
  await expect(fitStatus).toContainText('pt short');

  await auto.uncheck();
  const slider = page.getByLabel('Allowed width');
  const maximum = Number(await slider.getAttribute('max'));
  await slider.focus();
  await slider.press('End');
  await expect(slider).toHaveValue(String(maximum));
  await expect(fitStatus).toContainText('pt short');
  await expect(page.getByText(/This text overflows the allowed region/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
});

test('Text Colour stays unobscured at desktop and narrow widths', async ({ page }) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await openFixture(page, '30-wkhtmltopdf-rich-line.pdf');
    await selectEditableText(page, /this is a bold text — Editable/);

    const geometry = await page.locator('.text-colour-control').evaluate((label) => {
      const text = label.firstChild;
      const input = label.querySelector('input[type="color"]');
      if (text === null || input === null) {
        throw new Error('Text Colour structure is incomplete');
      }
      const range = document.createRange();
      range.selectNodeContents(text);
      const textBox = range.getBoundingClientRect();
      const inputBox = input.getBoundingClientRect();
      return { textRight: textBox.right, inputLeft: inputBox.left };
    });
    expect(geometry.inputLeft).toBeGreaterThan(geometry.textRight);
    await expect(page.getByLabel('Text Colour')).toBeVisible();
  }
});

test('unmatched local-font status has its own line and actions stay inside the dialog', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'queryLocalFonts', {
      configurable: true,
      value: async () => [{
        postscriptName: 'UnrelatedLocalFont-Regular',
        fullName: 'Unrelated Local Font',
        family: 'Unrelated Local Font',
        style: 'Regular',
        blob: async () => new Blob(),
      }],
    });
  });

  const localPdf = process.env.PDF_SCRUBBER_MISSING_FONT_PDF;
  const documents = [
    { path: fixture('30-wkhtmltopdf-rich-line.pdf'), minimumStatuses: 2 },
    ...(localPdf === undefined ? [] : [{ path: localPdf, minimumStatuses: 1 }]),
  ];

  for (const document of documents) {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await page.getByLabel('Open PDF').setInputFiles(document.path);
      await expect(page.getByTestId('pdf-canvas')).toBeVisible();
      await page.getByRole('button', { name: 'Fonts needed for editing' }).click();

      const dialog = page.getByRole('dialog', { name: 'Fonts needed for editing' });
      const enableLocalFonts = dialog.getByRole('button', { name: 'Enable local fonts' });
      await expect(enableLocalFonts).toBeVisible();
      await enableLocalFonts.click();

      const statuses = dialog.getByText('No matching Windows font found.', { exact: true });
      await expect(statuses.first()).toHaveText('No matching Windows font found.');
      expect(await statuses.count()).toBeGreaterThanOrEqual(document.minimumStatuses);

      const geometry = await dialog.evaluate((dialogElement) => {
        const dialogBox = dialogElement.getBoundingClientRect();
        const dialogStyle = getComputedStyle(dialogElement);
        const dialogInnerLeft = dialogBox.left
          + Number.parseFloat(dialogStyle.borderLeftWidth)
          + Number.parseFloat(dialogStyle.paddingLeft);
        const dialogInnerRight = dialogBox.right
          - Number.parseFloat(dialogStyle.borderRightWidth)
          - Number.parseFloat(dialogStyle.paddingRight);
        const rows = [...dialogElement.querySelectorAll('.missing-font-row')].map((row) => {
          const title = row.querySelector('strong');
          const status = row.querySelector('.missing-font-status')
            ?? row.querySelector('.missing-font-actions > span');
          const actions = row.querySelector('.missing-font-actions');
          if (title === null || status === null || actions === null) {
            throw new Error('Missing-font row is missing its title, status, or actions');
          }
          const titleBox = title.getBoundingClientRect();
          const statusBox = status.getBoundingClientRect();
          const actionsBox = actions.getBoundingClientRect();
          const controls = [...actions.querySelectorAll('button, a')].map((control) => {
            const box = control.getBoundingClientRect();
            return { left: box.left, right: box.right };
          });
          return {
            titleBottom: titleBox.bottom,
            statusTop: statusBox.top,
            statusBottom: statusBox.bottom,
            actionsTop: actionsBox.top,
            actionsRight: actionsBox.right,
            actionsClientWidth: actions.clientWidth,
            actionsScrollWidth: actions.scrollWidth,
            actionsFlexWrap: getComputedStyle(actions).flexWrap,
            controls,
          };
        });
        return {
          dialogClientWidth: dialogElement.clientWidth,
          dialogScrollWidth: dialogElement.scrollWidth,
          dialogInnerLeft,
          dialogInnerRight,
          rows,
        };
      });

      expect(geometry.dialogScrollWidth).toBeLessThanOrEqual(geometry.dialogClientWidth);
      expect(geometry.rows.length).toBeGreaterThan(0);
      for (const row of geometry.rows) {
        expect(row.statusTop).toBeGreaterThanOrEqual(row.titleBottom - 1);
        expect(row.actionsTop).toBeGreaterThanOrEqual(row.statusBottom - 1);
        expect(row.actionsFlexWrap).toBe('wrap');
        expect(row.actionsScrollWidth).toBeLessThanOrEqual(row.actionsClientWidth + 1);
        expect(row.actionsRight).toBeLessThanOrEqual(geometry.dialogInnerRight + 1);
        expect(row.controls).toHaveLength(2);
        for (const control of row.controls) {
          expect(control.left).toBeGreaterThanOrEqual(geometry.dialogInnerLeft - 1);
          expect(control.right).toBeLessThanOrEqual(geometry.dialogInnerRight + 1);
        }
      }
    }
  }
});
