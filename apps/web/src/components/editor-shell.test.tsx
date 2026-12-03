import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import { App } from '../app';
import type { EditorSnapshot } from '../model/editor-state';
import type { EditorController } from '../session/editor-controller';

function readyController(
  overrides: Partial<EditorSnapshot> = {},
): EditorController & Readonly<{ publish(patch: Partial<EditorSnapshot>): void }> {
  let snapshot: EditorSnapshot = {
    phase: 'ready',
    generation: 1,
    fileName: 'report.pdf',
    pageIndex: 0,
    pageCount: 1,
    zoom: 1,
    fitMode: 'page',
    tool: 'select',
    showOverlays: true,
    analysis: null,
    fonts: [],
    fontInventoryState: 'ready',
    editingFonts: [],
    selection: null,
    replacement: '',
    acceptSubstitution: false,
    preview: null,
    richEditor: null,
    imageCapability: { kind: 'plain' },
    imageDraft: null,
    images: [],
    selectedImageId: null,
    imageError: null,
    isDownloading: false,
    isSaving: false,
    hasEdits: false,
    hasUnsavedChanges: false,
    hasWritableFileHandle: false,
    downloadAvailable: false,
    displayVersion: 0,
    status: 'Ready',
    error: null,
    ...overrides,
  };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish: (patch: Partial<EditorSnapshot>) => {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
    close: vi.fn().mockResolvedValue(undefined),
    save: vi.fn().mockResolvedValue(undefined),
    saveAs: vi.fn().mockResolvedValue(undefined),
    downloadCurrent: vi.fn().mockResolvedValue({
      sourceFileName: 'report.pdf',
      bytes: Uint8Array.of(1, 2, 3),
    }),
    downloadCurrentDocument: vi.fn().mockResolvedValue({
      sourceFileName: 'report.pdf',
      bytes: Uint8Array.of(1, 2, 3),
    }),
    getDisplayPage: vi.fn(() => new Promise(() => undefined)),
    setPage: vi.fn().mockResolvedValue(undefined),
    setZoom: vi.fn(),
    setTool: vi.fn(),
    setShowOverlays: vi.fn(),
    canInsertImages: vi.fn(() => true),
    registerFont: vi.fn(),
    insertImage: vi.fn().mockResolvedValue(undefined),
    confirmImageAccessibility: vi.fn(() => true),
    cancelImageAccessibilityDraft: vi.fn(),
    editImageAccessibility: vi.fn(),
    reset: vi.fn().mockResolvedValue(undefined),
    reportDisplayError: vi.fn(),
  } as unknown as EditorController & Readonly<{
    publish(patch: Partial<EditorSnapshot>): void;
  }>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows only implemented editor tools and current page controls', () => {
  render(<App controller={readyController({ fileName: 'report.pdf', pageCount: 3 })} />);

  expect(screen.getByRole('button', { name: 'Select text' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Pan document' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show editable text' })).toBeTruthy();
  const fontsLauncher = screen.getByRole('button', { name: 'Fonts needed for editing' });
  expect(fontsLauncher.textContent).toContain('Fonts');
  expect((screen.getByLabelText('Page number') as HTMLInputElement).value).toBe('1');
  expect(screen.queryByRole('button', { name: /add image/i })).toBeNull();
});

it('places image insertion and Reset before Save as and Save', async () => {
  const controller = readyController();
  const { unmount } = render(<App controller={controller} />);

  const actions = document.querySelector('.document-actions')!;
  const buttons = Array.from(actions.querySelectorAll('button'));
  expect(buttons.map((button) => button.textContent)).toEqual([
    'Insert image',
    'Reset',
    'Save as...',
    'Save',
  ]);
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
  expect(screen.getByLabelText('Choose image to insert').getAttribute('accept'))
    .toContain('image/jpeg');

  await userEvent.click(screen.getByRole('button', { name: 'Insert image' }));
  fireEvent(screen.getByLabelText('Choose image to insert'), new Event('cancel', { bubbles: true }));

  expect(controller.insertImage).not.toHaveBeenCalled();
});

it('saves through the active handle and adopts only a successfully selected Save as target', async () => {
  const controller = readyController({
    hasUnsavedChanges: true,
    hasWritableFileHandle: true,
  });
  const target = { name: 'copy.pdf' };
  const picker = vi.fn().mockResolvedValue(target);
  vi.stubGlobal('showSaveFilePicker', picker);
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(controller.save).toHaveBeenCalledTimes(1);
  expect(controller.downloadCurrent).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole('button', { name: 'Save as...' }));
  await waitFor(() => expect(controller.saveAs).toHaveBeenCalledWith(target));
  expect(picker).toHaveBeenCalledWith({
    suggestedName: 'report.pdf',
    types: [{
      description: 'PDF documents',
      accept: { 'application/pdf': ['.pdf'] },
    }],
  });
});

it('keeps the current document and warning when the Save as picker is cancelled', async () => {
  const controller = readyController({ hasUnsavedChanges: true });
  const picker = vi.fn().mockRejectedValue(Object.assign(new Error('cancelled'), {
    name: 'AbortError',
  }));
  vi.stubGlobal('showSaveFilePicker', picker);
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('button', { name: 'Save as...' }));
  await waitFor(() => expect(picker).toHaveBeenCalledTimes(1));

  expect(controller.saveAs).not.toHaveBeenCalled();
  expect(controller.getSnapshot()).toMatchObject({
    fileName: 'report.pdf',
    hasUnsavedChanges: true,
  });
});

it('offers a download-only copy without claiming the document was saved', async () => {
  const controller = readyController({ hasUnsavedChanges: true });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download-copy');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.stubGlobal('showSaveFilePicker', undefined);
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('button', { name: 'Save as...' }));

  await waitFor(() => expect(controller.downloadCurrentDocument).toHaveBeenCalledTimes(1));
  expect(click).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/The original was not changed/)).toBeTruthy();
  expect(controller.getSnapshot().hasUnsavedChanges).toBe(true);
});

it('attaches the plain dirty filename to the document title and guards unload only while dirty', async () => {
  const controller = readyController({
    fileName: 'report <draft>.pdf',
    hasUnsavedChanges: true,
  });
  const { unmount } = render(<App controller={controller} />);

  await waitFor(() => expect(document.title)
    .toBe('report <draft>.pdf — Unsaved changes | PDF-Scrubber'));
  const dirtyUnload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(dirtyUnload);
  expect(dirtyUnload.defaultPrevented).toBe(true);

  unmount();
  render(<App controller={readyController({ hasUnsavedChanges: false })} />);
  await waitFor(() => expect(document.title).toBe('PDF-Scrubber'));
  const cleanUnload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(cleanUnload);
  expect(cleanUnload.defaultPrevented).toBe(false);
});

it('disables Reset while a save is in progress', () => {
  render(<App controller={readyController({ isSaving: true, hasEdits: true })} />);

  expect(screen.getByRole('button', { name: 'Reset' })).toHaveProperty('disabled', true);
});

it('announces image validation errors inside the editor', () => {
  render(<App controller={readyController({ imageError: 'Choose a readable PNG or JPEG image.' })} />);

  expect(screen.getByRole('alert').textContent).toBe('Choose a readable PNG or JPEG image.');
});

it('shows blocked image capability beside the disabled action without raising an open alert', () => {
  render(<App controller={readyController({
    imageCapability: { kind: 'blocked', reason: 'Tagged structure could not be safely inspected.' },
  })} />);

  expect(screen.getByRole('button', { name: 'Insert image' })).toHaveProperty('disabled', true);
  expect(screen.getByText('Tagged structure could not be safely inspected.')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('dialog', { name: /image/i })).toBeNull();
});

it('offers labelled, initially unselected placement choices and validates meaningful fields', async () => {
  const controller = readyController({
    imageCapability: { kind: 'tagged', anchors: [
      { id: 'p1', role: 'P', label: 'First paragraph: Overview' },
    ] },
    imageDraft: {
      id: 'image-draft-1',
      pageIndex: 0,
      bounds: { x: 10, y: 20, width: 160, height: 80 },
      format: 'png',
      previewUrl: 'blob:draft',
      initialAccessibility: null,
      editingImageId: null,
    },
  });
  render(<App controller={controller} />);

  const decorative = screen.getByRole('radio', { name: 'Decorative image' }) as HTMLInputElement;
  const meaningful = screen.getByRole('radio', { name: 'Meaningful image' }) as HTMLInputElement;
  expect(decorative.checked).toBe(false);
  expect(meaningful.checked).toBe(false);
  expect(screen.getByLabelText('Alternative text')).toBeTruthy();
  const anchor = screen.getByRole('combobox', { name: 'Reading anchor' });
  expect(anchor.textContent).toContain('P: First paragraph: Overview');
  const position = screen.getByRole('combobox', { name: 'Position in reading order' }) as HTMLSelectElement;
  const confirm = screen.getByRole('button', { name: 'Add image' });
  expect(confirm).toHaveProperty('disabled', true);

  await userEvent.click(meaningful);
  expect(confirm).toHaveProperty('disabled', true);
  await userEvent.type(screen.getByLabelText('Alternative text'), 'A process diagram');
  expect(confirm).toHaveProperty('disabled', true);
  await userEvent.selectOptions(anchor, 'p1');
  expect(confirm).toHaveProperty('disabled', false);

  expect(position).toHaveProperty('disabled', false);
  expect(position.querySelectorAll('option')).toHaveLength(2);
  await userEvent.selectOptions(position, 'after');
  expect(position.value).toBe('after');
  await userEvent.click(confirm);
  expect(controller.confirmImageAccessibility).toHaveBeenCalledWith({
    kind: 'meaningful',
    alt: 'A process diagram',
    anchorId: 'p1',
    side: 'after',
  });
});

it('allows decorative images without text or a reading anchor', async () => {
  const controller = readyController({
    imageCapability: { kind: 'tagged', anchors: [] },
    imageDraft: {
      id: 'image-draft-1',
      pageIndex: 0,
      bounds: { x: 10, y: 20, width: 160, height: 80 },
      format: 'png',
      previewUrl: 'blob:draft',
      initialAccessibility: null,
      editingImageId: null,
    },
  });
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('radio', { name: 'Decorative image' }));
  expect(screen.getByRole('button', { name: 'Add image' })).toHaveProperty('disabled', false);
  await userEvent.click(screen.getByRole('button', { name: 'Add image' }));
  expect(controller.confirmImageAccessibility).toHaveBeenCalledWith({ kind: 'decorative' });
  expect(controller.cancelImageAccessibilityDraft).not.toHaveBeenCalled();
});

it('explains a stale reading anchor and requires an explicit replacement', async () => {
  const controller = readyController({
    imageCapability: { kind: 'tagged', anchors: [
      { id: 'p2', role: 'P', label: 'Current paragraph' },
    ] },
    imageDraft: {
      id: 'image-1',
      pageIndex: 0,
      bounds: { x: 10, y: 20, width: 160, height: 80 },
      format: 'png',
      previewUrl: 'blob:placed',
      initialAccessibility: {
        kind: 'meaningful',
        alt: 'Existing description',
        anchorId: 'stale-anchor',
        side: 'after',
      },
      editingImageId: 'image-1',
    },
  });
  render(<App controller={controller} />);

  const save = screen.getByRole('button', { name: 'Save accessibility' });
  expect(screen.getByRole('alert').textContent)
    .toContain('reading anchor is no longer available');
  expect(save).toHaveProperty('disabled', true);
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Reading anchor' }), 'p2');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(save).toHaveProperty('disabled', false);
  await userEvent.click(save);

  expect(controller.confirmImageAccessibility).toHaveBeenCalledWith({
    kind: 'meaningful',
    alt: 'Existing description',
    anchorId: 'p2',
    side: 'after',
  });
});

it('supports Escape cancellation and restores the insertion action focus', async () => {
  const controller = readyController({
    imageCapability: { kind: 'tagged', anchors: [] },
    imageDraft: {
      id: 'image-draft-1',
      pageIndex: 0,
      bounds: { x: 10, y: 20, width: 160, height: 80 },
      format: 'png',
      previewUrl: 'blob:draft',
      initialAccessibility: null,
      editingImageId: null,
    },
  });
  const cancel = vi.fn(() => controller.publish({ imageDraft: null }));
  Object.assign(controller, { cancelImageAccessibilityDraft: cancel });
  render(<App controller={controller} />);

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(document.activeElement)
    .toBe(screen.getByRole('button', { name: 'Insert image' })));
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('restores insertion focus after confirming a meaningful image', async () => {
  const controller = readyController({
    imageCapability: { kind: 'tagged', anchors: [{ id: 'p1', role: 'P', label: 'First paragraph' }] },
    imageDraft: {
      id: 'image-draft-1',
      pageIndex: 0,
      bounds: { x: 10, y: 20, width: 160, height: 80 },
      format: 'png',
      previewUrl: 'blob:draft',
      initialAccessibility: null,
      editingImageId: null,
    },
  });
  const confirm = vi.fn(() => controller.publish({ imageDraft: null }));
  Object.assign(controller, { confirmImageAccessibility: confirm });
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('radio', { name: 'Meaningful image' }));
  await userEvent.type(screen.getByLabelText('Alternative text'), 'A process diagram');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Reading anchor' }), 'p1');
  await userEvent.click(screen.getByRole('button', { name: 'Add image' }));

  await waitFor(() => expect(document.activeElement)
    .toBe(screen.getByRole('button', { name: 'Insert image' })));
  expect(confirm).toHaveBeenCalledWith({
    kind: 'meaningful',
    alt: 'A process diagram',
    anchorId: 'p1',
    side: 'before',
  });
});

it('does not show an accessibility prompt for ordinary untagged image insertion', () => {
  render(<App controller={readyController({
    imageCapability: { kind: 'plain' },
    imageDraft: null,
  })} />);

  expect(screen.queryByRole('dialog', { name: /image/i })).toBeNull();
});

it('edits placed image accessibility and restores focus after save or cancel', async () => {
  const original = {
    kind: 'meaningful' as const,
    alt: 'Original description',
    anchorId: 'p1',
    side: 'after' as const,
  };
  const image = {
    id: 'image-1',
    pageIndex: 0,
    bounds: { x: 10, y: 20, width: 160, height: 80 },
    format: 'png' as const,
    previewUrl: 'blob:placed',
    accessibility: original,
  };
  const draft = {
    ...image,
    initialAccessibility: original,
    editingImageId: image.id,
  };
  const controller = readyController({
    imageCapability: { kind: 'tagged', anchors: [
      { id: 'p1', role: 'P', label: 'First paragraph' },
      { id: 'p2', role: 'P', label: 'Second paragraph' },
    ] },
    images: [image],
    selectedImageId: 'image-1',
  });
  const edit = vi.fn(() => controller.publish({ imageDraft: draft }));
  const confirm = vi.fn(() => {
    controller.publish({ imageDraft: null });
    return true;
  });
  const cancel = vi.fn(() => controller.publish({ imageDraft: null }));
  Object.assign(controller, {
    editImageAccessibility: edit,
    confirmImageAccessibility: confirm,
    cancelImageAccessibilityDraft: cancel,
  });
  render(<App controller={controller} />);

  const editButton = screen.getByRole('button', { name: 'Edit image accessibility' });
  await userEvent.click(editButton);
  expect(edit).toHaveBeenCalledWith('image-1');
  expect((screen.getByRole('radio', { name: 'Meaningful image' }) as HTMLInputElement).checked)
    .toBe(true);
  expect(screen.getByLabelText('Alternative text')).toHaveProperty('value', 'Original description');
  expect(screen.getByRole('combobox', { name: 'Reading anchor' })).toHaveProperty('value', 'p1');

  await userEvent.clear(screen.getByLabelText('Alternative text'));
  await userEvent.type(screen.getByLabelText('Alternative text'), 'Updated description');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Reading anchor' }), 'p2');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Position in reading order' }), 'before');
  await userEvent.click(screen.getByRole('button', { name: 'Save accessibility' }));

  await waitFor(() => expect(document.activeElement).toBe(editButton));
  expect(confirm).toHaveBeenCalledWith({
    kind: 'meaningful',
    alt: 'Updated description',
    anchorId: 'p2',
    side: 'before',
  });

  await userEvent.click(editButton);
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(document.activeElement).toBe(editButton));
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('opens missing fonts without changing editor mode and restores launcher focus', async () => {
  const controller = readyController({
    tool: 'pan',
    showOverlays: false,
    fontInventoryState: 'ready',
    editingFonts: [{ name: 'DejaVuSans', reason: 'not-embedded' }],
  });
  render(<App controller={controller} />);
  const launcher = screen.getByRole('button', { name: 'Fonts needed for editing' });

  await userEvent.click(launcher);
  expect(launcher.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('dialog', { name: 'Fonts needed for editing' })).toBeTruthy();
  expect(screen.getByText('DejaVuSans')).toBeTruthy();
  expect(controller.setTool).not.toHaveBeenCalled();
  expect(controller.setShowOverlays).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog', { name: 'Fonts needed for editing' })).toBeNull();
  expect(document.activeElement).toBe(launcher);
  expect(launcher.getAttribute('aria-expanded')).toBe('false');
});

it('closes missing fonts from a focused descendant with Escape and restores launcher focus', async () => {
  const controller = readyController({
    tool: 'pan',
    showOverlays: false,
    fontInventoryState: 'ready',
    editingFonts: [{ name: 'DejaVuSans', reason: 'not-embedded' }],
  });
  render(<App controller={controller} />);
  const launcher = screen.getByRole('button', { name: 'Fonts needed for editing' });

  await userEvent.click(launcher);
  const closeButton = screen.getByRole('button', { name: 'Close' });
  expect(document.activeElement).toBe(closeButton);
  await userEvent.keyboard('{Escape}');

  expect(screen.queryByRole('dialog', { name: 'Fonts needed for editing' })).toBeNull();
  expect(document.activeElement).toBe(launcher);
  expect(launcher.getAttribute('aria-expanded')).toBe('false');
  expect(controller.setTool).not.toHaveBeenCalled();
  expect(controller.setShowOverlays).not.toHaveBeenCalled();
});

it('changes only implemented tool state', async () => {
  const controller = readyController({ tool: 'select', showOverlays: false });
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('button', { name: 'Pan document' }));
  await userEvent.click(screen.getByRole('button', { name: 'Show editable text' }));

  expect(controller.setTool).toHaveBeenCalledWith('pan');
  expect(controller.setShowOverlays).toHaveBeenCalledWith(true);
});

it('uses one-based clamped page navigation', async () => {
  const controller = readyController({ pageCount: 3, pageIndex: 0 });
  render(<App controller={controller} />);

  await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
  const pageInput = screen.getByLabelText('Page number');
  await userEvent.clear(pageInput);
  await userEvent.type(pageInput, '99{Enter}');

  expect(controller.setPage).toHaveBeenNthCalledWith(1, 1);
  expect(controller.setPage).toHaveBeenNthCalledWith(2, 2);
});
