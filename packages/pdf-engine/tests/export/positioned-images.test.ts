import { readFile } from 'node:fs/promises';

import { createCanvas } from '@napi-rs/canvas';
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFOperator,
  PDFOperatorNames,
  PDFPage,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
  concatTransformationMatrix,
  degrees,
  endMarkedContent,
} from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PNG } from 'pngjs';
import { describe, expect, test, vi } from 'vitest';

import { PdfEngineSessions } from '../../src/engine';
import { PROVISIONAL_LIMITS } from '../../src/limits';
import { spanAddressKey } from '../../src/model';
import { ObjectStore } from '../../src/pdf/object-store';
import {
  resolveReadingAnchor,
  type ImageAccessibility,
} from '../../src/pdf/image-structure';
import { detectDocumentPolicy } from '../../src/pdf/policy';
import { tokeniseContentStream } from '../../src/content/tokeniser';
import type { RuntimeValidationEvidence } from '../../src/validation/pdfjs-validator';

const FONT_PATH = 'node_modules/@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff';
const XMP_PACKET = new TextEncoder().encode(
  '<?xpacket begin="\uFEFF"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="2" pdfaid:conformance="B"/></x:xmpmeta><?xpacket end="w"?>',
);

type TestPlacement = Readonly<{
  pageIndex: number;
  bounds: Readonly<{ x: number; y: number; width: number; height: number }>;
  format: 'png' | 'jpeg';
  bytes: Uint8Array;
  accessibility?: ImageAccessibility;
}>;

type RenderedPage = Readonly<{
  width: number;
  height: number;
  pageWidth: number;
  pageHeight: number;
  rgba: Uint8Array;
  text: string;
}>;

function validation(valid: boolean): RuntimeValidationEvidence {
  return Object.freeze({
    consumer: 'pdfjs',
    valid,
    checks: Object.freeze(valid ? ['accepted'] : ['rejected']),
    extraction: Object.freeze({
      items: Object.freeze([]),
      targetText: '',
      oldTextAbsentAtTarget: valid,
      newTextPresentAtTarget: valid,
      oldTextOutsideTargetCount: 0,
      outsideTextPreserved: true,
    }),
    render: Object.freeze({
      dpi: 144,
      width: 1,
      height: 1,
      pageWidth: 1,
      pageHeight: 1,
      rgba: new Uint8Array(4),
    }),
  });
}

async function createEngine(
  valid = true,
  limits = PROVISIONAL_LIMITS,
  imageExportValid = true,
): Promise<PdfEngineSessions> {
  const fontBytes = new Uint8Array(await readFile(FONT_PATH));
  return new PdfEngineSessions({
    limits,
    substituteFont: Object.freeze({
      bytes: fontBytes,
      family: 'Noto Sans',
      version: '5.3.0',
      licence: 'OFL-1.1',
      source: '@fontsource/noto-sans',
    }),
    validator: async (_source, _candidate, expectation) => validation(
      expectation.oldText === '' && expectation.newText === ''
        ? imageExportValid
        : valid,
    ),
  });
}

function quadrantPng(red = 255): Uint8Array {
  const png = new PNG({ width: 32, height: 32 });
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      const offset = (y * png.width + x) * 4;
      const colour = y < 16
        ? x < 16 ? [red, 0, 0] : [0, 255, 0]
        : x < 16 ? [0, 0, 255] : [red, 255, 0];
      png.data[offset] = colour[0]!;
      png.data[offset + 1] = colour[1]!;
      png.data[offset + 2] = colour[2]!;
      png.data[offset + 3] = 255;
    }
  }
  return new Uint8Array(PNG.sync.write(png));
}

function quadrantJpeg(): Uint8Array {
  const canvas = createCanvas(32, 32);
  const context = canvas.getContext('2d');
  context.fillStyle = 'red';
  context.fillRect(0, 0, 16, 16);
  context.fillStyle = 'lime';
  context.fillRect(16, 0, 16, 16);
  context.fillStyle = 'blue';
  context.fillRect(0, 16, 16, 16);
  context.fillStyle = 'yellow';
  context.fillRect(16, 16, 16, 16);
  return new Uint8Array(canvas.toBuffer('image/jpeg'));
}

function transparentPng(): Uint8Array {
  return new Uint8Array(PNG.sync.write(new PNG({ width: 32, height: 32 })));
}

async function createSourcePdf(options: Readonly<{
  rotatedCropped?: boolean;
  text?: boolean;
  info?: boolean;
  invalidRotation?: boolean;
  tagged?: boolean;
  pdfUa?: boolean;
}> = {}): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const page = document.addPage([200, 200]);
  if (options.rotatedCropped) {
    page.setMediaBox(20, 30, 100, 80);
    page.setCropBox(30, 40, 80, 60);
    page.setRotation(degrees(90));
    page.node.set(PDFName.of('UserUnit'), PDFNumber.of(2));
  }
  if (options.invalidRotation) page.node.set(PDFName.of('Rotate'), PDFNumber.of(45));
  if (options.text) {
    const font = await document.embedFont(StandardFonts.Helvetica);
    page.drawText('Keep this text', { x: 35, y: 60, size: 12, font });
  }
  if (options.tagged) {
    const markInfo = PDFDict.withContext(document.context);
    markInfo.set(PDFName.of('Marked'), PDFBool.True);
    document.catalog.set(PDFName.of('MarkInfo'), markInfo);
    document.catalog.set(
      PDFName.of('StructTreeRoot'),
      document.context.register(PDFDict.withContext(document.context)),
    );
  }
  if (options.info) {
    const info = PDFDict.withContext(document.context);
    info.set(PDFName.of('Creator'), PDFHexString.fromText('Original creator'));
    info.set(PDFName.of('CustomKey'), PDFHexString.fromText('Original custom value'));
    document.context.trailerInfo.Info = document.context.register(info);
  } else {
    delete document.context.trailerInfo.Info;
  }
  const metadata = options.pdfUa
    ? new TextEncoder().encode(
        '<?xpacket begin="\uFEFF"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="2" pdfaid:conformance="B" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/" pdfuaid:part="1"/></x:xmpmeta><?xpacket end="w"?>',
      )
    : XMP_PACKET;
  document.catalog.set(
    PDFName.of('Metadata'),
    document.context.register(document.context.stream(metadata, {
      Type: 'Metadata',
      Subtype: 'XML',
    })),
  );
  return document.save({
    useObjectStreams: false,
    addDefaultPage: false,
    updateFieldAppearances: false,
  });
}

async function createPdfWithSharedPageResources(): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const first = document.addPage([200, 200]);
  const second = document.addPage([200, 200]);
  const sharedResources = document.context.register(PDFDict.withContext(document.context));
  first.node.set(PDFName.of('Resources'), sharedResources);
  second.node.set(PDFName.of('Resources'), sharedResources);
  return document.save({ useObjectStreams: false, addDefaultPage: false });
}

async function createTaggedParagraphPdf(options: Readonly<{
  mismatchParentTree?: boolean;
  cyclicStructure?: boolean;
  customParagraphRole?: boolean;
  inheritedPage?: boolean;
  useMcr?: boolean;
  nestedParentTree?: boolean;
  includeObjectReference?: boolean;
  duplicateParentTreeKey?: boolean;
  directHeadingAfterSection?: boolean;
  missingPageMapping?: boolean;
  paragraphActualText?: boolean;
  inlineStrong?: boolean;
  noSafeAnchorParent?: boolean;
}> = {}): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const page = document.addPage([200, 200]);
  const context = document.context;
  const structureTree = PDFDict.withContext(context);
  structureTree.set(PDFName.of('Type'), PDFName.of('StructTreeRoot'));
  const structureTreeRef = context.register(structureTree);
  const documentElement = PDFDict.withContext(context);
  documentElement.set(PDFName.of('Type'), PDFName.of('StructElem'));
  documentElement.set(PDFName.of('S'), PDFName.of('Document'));
  documentElement.set(PDFName.of('P'), structureTreeRef);
  const documentElementRef = context.register(documentElement);
  const section = PDFDict.withContext(context);
  section.set(PDFName.of('Type'), PDFName.of('StructElem'));
  section.set(PDFName.of('S'), PDFName.of(options.noSafeAnchorParent ? 'NonStruct' : 'Sect'));
  section.set(PDFName.of('P'), documentElementRef);
  if (options.inheritedPage) section.set(PDFName.of('Pg'), page.ref);
  const sectionRef = context.register(section);
  const paragraphContentOwners: ReturnType<typeof context.register>[] = [];
  const paragraphs = [0, 1].map((mcid) => {
    const paragraph = PDFDict.withContext(context);
    paragraph.set(PDFName.of('Type'), PDFName.of('StructElem'));
    paragraph.set(PDFName.of('S'), PDFName.of(options.customParagraphRole ? 'BodyPara' : 'P'));
    paragraph.set(PDFName.of('P'), sectionRef);
    if (!options.inheritedPage) paragraph.set(PDFName.of('Pg'), page.ref);
    if (options.paragraphActualText) {
      paragraph.set(
        PDFName.of('ActualText'),
        PDFHexString.fromText(mcid === 0 ? 'First paragraph excerpt' : 'Second paragraph excerpt'),
      );
    }
    const contentItem = options.useMcr
      ? (() => {
          const mcr = PDFDict.withContext(context);
          mcr.set(PDFName.of('Type'), PDFName.of('MCR'));
          mcr.set(PDFName.of('MCID'), PDFNumber.of(options.mismatchParentTree && mcid === 0 ? 2 : mcid));
          return mcr;
        })()
      : PDFNumber.of(options.mismatchParentTree && mcid === 0 ? 2 : mcid);
    const paragraphRef = context.register(paragraph);
    if (options.inlineStrong) {
      const strong = PDFDict.withContext(context);
      strong.set(PDFName.of('Type'), PDFName.of('StructElem'));
      strong.set(PDFName.of('S'), PDFName.of('Strong'));
      strong.set(PDFName.of('P'), paragraphRef);
      strong.set(PDFName.of('K'), contentItem);
      const strongRef = context.register(strong);
      paragraph.set(PDFName.of('K'), strongRef);
      paragraphContentOwners.push(strongRef);
    } else {
      paragraph.set(PDFName.of('K'), contentItem);
      paragraphContentOwners.push(paragraphRef);
    }
    return paragraphRef;
  });
  const sectionKids = PDFArray.withContext(context);
  for (const paragraph of paragraphs) sectionKids.push(paragraph);
  let annotationRef: ReturnType<typeof context.register> | undefined;
  let linkRef: ReturnType<typeof context.register> | undefined;
  if (options.includeObjectReference) {
    const annotation = PDFDict.withContext(context);
    annotation.set(PDFName.of('Type'), PDFName.of('Annot'));
    annotation.set(PDFName.of('Subtype'), PDFName.of('Link'));
    annotation.set(PDFName.of('StructParent'), PDFNumber.of(1));
    annotation.set(PDFName.of('P'), page.ref);
    annotationRef = context.register(annotation);
    const objectReference = PDFDict.withContext(context);
    objectReference.set(PDFName.of('Type'), PDFName.of('OBJR'));
    objectReference.set(PDFName.of('Obj'), annotationRef);
    const link = PDFDict.withContext(context);
    link.set(PDFName.of('Type'), PDFName.of('StructElem'));
    link.set(PDFName.of('S'), PDFName.of('Link'));
    link.set(PDFName.of('P'), sectionRef);
    link.set(PDFName.of('Pg'), page.ref);
    link.set(PDFName.of('K'), objectReference);
    linkRef = context.register(link);
    sectionKids.push(linkRef);
  }
  section.set(PDFName.of('K'), options.cyclicStructure ? sectionRef : sectionKids);
  let directHeadingRef: ReturnType<typeof context.register> | undefined;
  if (options.directHeadingAfterSection) {
    const heading = PDFDict.withContext(context);
    heading.set(PDFName.of('Type'), PDFName.of('StructElem'));
    heading.set(PDFName.of('S'), PDFName.of('H1'));
    heading.set(PDFName.of('P'), documentElementRef);
    heading.set(PDFName.of('Pg'), page.ref);
    heading.set(PDFName.of('K'), PDFNumber.of(2));
    directHeadingRef = context.register(heading);
    const documentKids = PDFArray.withContext(context);
    documentKids.push(sectionRef);
    documentKids.push(directHeadingRef);
    documentElement.set(PDFName.of('K'), documentKids);
  } else {
    documentElement.set(PDFName.of('K'), sectionRef);
  }
  structureTree.set(PDFName.of('K'), documentElementRef);

  const parentTree = PDFDict.withContext(context);
  const parentEntries = PDFArray.withContext(context);
  parentEntries.push(paragraphContentOwners[0]!);
  parentEntries.push(paragraphContentOwners[1]!);
  if (directHeadingRef !== undefined) parentEntries.push(directHeadingRef);
  const numberTreeEntries = PDFArray.withContext(context);
  if (!options.missingPageMapping) {
    numberTreeEntries.push(PDFNumber.of(0));
    numberTreeEntries.push(parentEntries);
  }
  if (annotationRef !== undefined && linkRef !== undefined) {
    numberTreeEntries.push(PDFNumber.of(1));
    numberTreeEntries.push(linkRef);
  }
  if (options.duplicateParentTreeKey) {
    numberTreeEntries.push(PDFNumber.of(0));
    numberTreeEntries.push(parentEntries);
  }
  if (options.nestedParentTree) {
    const leaf = PDFDict.withContext(context);
    leaf.set(PDFName.of('Nums'), numberTreeEntries);
    const kids = PDFArray.withContext(context);
    kids.push(context.register(leaf));
    parentTree.set(PDFName.of('Kids'), kids);
    const limits = PDFArray.withContext(context);
    limits.push(PDFNumber.of(0));
    limits.push(PDFNumber.of(annotationRef === undefined ? 0 : 1));
    parentTree.set(PDFName.of('Limits'), limits);
  } else {
    parentTree.set(PDFName.of('Nums'), numberTreeEntries);
  }
  structureTree.set(PDFName.of('ParentTree'), context.register(parentTree));
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  if (options.customParagraphRole) {
    const roleMap = PDFDict.withContext(context);
    roleMap.set(PDFName.of('BodyPara'), PDFName.of('P'));
    structureTree.set(PDFName.of('RoleMap'), roleMap);
  }

  const markInfo = PDFDict.withContext(context);
  markInfo.set(PDFName.of('Marked'), PDFBool.True);
  document.catalog.set(PDFName.of('MarkInfo'), markInfo);
  document.catalog.set(PDFName.of('StructTreeRoot'), structureTreeRef);
  for (const mcid of [0, 1]) {
    const properties = PDFDict.withContext(context);
    properties.set(PDFName.of('MCID'), PDFNumber.of(mcid));
    page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [
      PDFName.of('P'),
      properties as unknown as PDFArray,
    ]), endMarkedContent());
  }
  return document.save({ useObjectStreams: false, addDefaultPage: false });
}

async function createTwoPageTaggedPdf(): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const pages = [document.addPage([200, 200]), document.addPage([200, 200])];
  const context = document.context;
  const structureTree = PDFDict.withContext(context);
  structureTree.set(PDFName.of('Type'), PDFName.of('StructTreeRoot'));
  const structureTreeRef = context.register(structureTree);
  const documentElement = PDFDict.withContext(context);
  documentElement.set(PDFName.of('Type'), PDFName.of('StructElem'));
  documentElement.set(PDFName.of('S'), PDFName.of('Document'));
  documentElement.set(PDFName.of('P'), structureTreeRef);
  const documentElementRef = context.register(documentElement);
  const section = PDFDict.withContext(context);
  section.set(PDFName.of('Type'), PDFName.of('StructElem'));
  section.set(PDFName.of('S'), PDFName.of('Sect'));
  section.set(PDFName.of('P'), documentElementRef);
  const sectionRef = context.register(section);
  const paragraphs = pages.map((page, pageIndex) => {
    const paragraph = PDFDict.withContext(context);
    paragraph.set(PDFName.of('Type'), PDFName.of('StructElem'));
    paragraph.set(PDFName.of('S'), PDFName.of('P'));
    paragraph.set(PDFName.of('P'), sectionRef);
    paragraph.set(PDFName.of('Pg'), page.ref);
    paragraph.set(PDFName.of('K'), PDFNumber.of(0));
    page.node.set(PDFName.of('StructParents'), PDFNumber.of(pageIndex));
    return context.register(paragraph);
  });
  const sectionKids = PDFArray.withContext(context);
  for (const paragraph of paragraphs) sectionKids.push(paragraph);
  section.set(PDFName.of('K'), sectionKids);
  documentElement.set(PDFName.of('K'), sectionRef);
  structureTree.set(PDFName.of('K'), documentElementRef);
  const numberTreeEntries = PDFArray.withContext(context);
  paragraphs.forEach((paragraph, pageIndex) => {
    const parentEntries = PDFArray.withContext(context);
    parentEntries.push(paragraph);
    numberTreeEntries.push(PDFNumber.of(pageIndex));
    numberTreeEntries.push(parentEntries);
  });
  const parentTree = PDFDict.withContext(context);
  parentTree.set(PDFName.of('Nums'), numberTreeEntries);
  structureTree.set(PDFName.of('ParentTree'), context.register(parentTree));
  const markInfo = PDFDict.withContext(context);
  markInfo.set(PDFName.of('Marked'), PDFBool.True);
  document.catalog.set(PDFName.of('MarkInfo'), markInfo);
  document.catalog.set(PDFName.of('StructTreeRoot'), structureTreeRef);
  return document.save({ useObjectStreams: false, addDefaultPage: false });
}

async function renderPage(bytes: Uint8Array, pageIndex = 0): Promise<RenderedPage> {
  const ownedBytes = new Uint8Array(bytes.byteLength);
  ownedBytes.set(bytes);
  const loadingTask = getDocument({
    data: ownedBytes,
    useWasm: true,
    verbosity: 0,
    disableFontFace: true,
  });
  try {
    const document = await loadingTask.promise;
    const page = await document.getPage(pageIndex + 1);
    const content = await page.getTextContent();
    const text = content.items
      .filter((item): item is typeof item & Readonly<{ str: string }> => 'str' in item)
      .map(({ str }) => str)
      .join(' ');
    const scale = 2;
    const viewport = page.getViewport({ scale });
    const width = Math.ceil(viewport.width);
    const height = Math.ceil(viewport.height);
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    await page.render({
      canvas,
      canvasContext: context,
      viewport,
    } as never).promise;
    return Object.freeze({
      width,
      height,
      pageWidth: viewport.width / scale,
      pageHeight: viewport.height / scale,
      rgba: new Uint8Array(context.getImageData(0, 0, width, height).data),
      text,
    });
  } finally {
    await loadingTask.destroy();
  }
}

function pixel(page: RenderedPage, x: number, y: number): readonly number[] {
  const offset = (y * page.width + x) * 4;
  return [page.rgba[offset]!, page.rgba[offset + 1]!, page.rgba[offset + 2]!];
}

function expectImageCorners(page: RenderedPage, bounds: TestPlacement['bounds']): void {
  const scaleX = page.width / page.pageWidth;
  const scaleY = page.height / page.pageHeight;
  const left = Math.round(bounds.x * scaleX);
  const right = Math.round((bounds.x + bounds.width) * scaleX);
  const top = Math.round((page.pageHeight - bounds.y - bounds.height) * scaleY);
  const bottom = Math.round((page.pageHeight - bounds.y) * scaleY);
  const insetX = Math.floor((right - left) / 4);
  const insetY = Math.floor((bottom - top) / 4);
  const samples = [
    [left + insetX, top + insetY, [255, 0, 0]],
    [right - insetX - 1, top + insetY, [0, 255, 0]],
    [left + insetX, bottom - insetY - 1, [0, 0, 255]],
    [right - insetX - 1, bottom - insetY - 1, [255, 255, 0]],
  ] as const;
  for (const [x, y, colour] of samples) {
    const actual = pixel(page, x, y);
    expect(actual[0]).toBeGreaterThanOrEqual(colour[0] - 2);
    expect(actual[0]).toBeLessThanOrEqual(colour[0] + 2);
    expect(actual[1]).toBeGreaterThanOrEqual(colour[1] - 2);
    expect(actual[1]).toBeLessThanOrEqual(colour[1] + 2);
    expect(actual[2]).toBeGreaterThanOrEqual(colour[2] - 2);
    expect(actual[2]).toBeLessThanOrEqual(colour[2] + 2);
  }
}

function expectPixelsOutsidePlacementsPreserved(
  source: RenderedPage,
  candidate: RenderedPage,
  placements: readonly TestPlacement[],
): void {
  expect(candidate.width).toBe(source.width);
  expect(candidate.height).toBe(source.height);
  const regions = placements.map(({ bounds }) => ({
    left: Math.floor(bounds.x * source.width / source.pageWidth),
    right: Math.ceil((bounds.x + bounds.width) * source.width / source.pageWidth),
    top: Math.floor((source.pageHeight - bounds.y - bounds.height)
      * source.height / source.pageHeight),
    bottom: Math.ceil((source.pageHeight - bounds.y)
      * source.height / source.pageHeight),
  }));
  for (let y = 0; y < source.height; y += 1) {
    for (let x = 0; x < source.width; x += 1) {
      if (regions.some(({ left, right, top, bottom }) =>
        x >= left && x < right && y >= top && y < bottom)) continue;
      expect(pixel(candidate, x, y), `pixel outside image placements at ${x},${y}`)
        .toEqual(pixel(source, x, y));
    }
  }
}

async function assertMetadataPreserved(
  sourceBytes: Uint8Array,
  outputBytes: Uint8Array,
  hasInfo: boolean,
): Promise<void> {
  const source = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const output = await PDFDocument.load(outputBytes, { updateMetadata: false });
  const sourceInfoRef = source.context.trailerInfo.Info;
  const outputInfoRef = output.context.trailerInfo.Info;
  expect(sourceInfoRef !== undefined).toBe(hasInfo);
  expect(outputInfoRef !== undefined).toBe(hasInfo);
  if (hasInfo && sourceInfoRef !== undefined && outputInfoRef !== undefined) {
    const sourceInfo = source.context.lookup(sourceInfoRef, PDFDict);
    const outputInfo = output.context.lookup(outputInfoRef, PDFDict);
    expect(outputInfo.lookupMaybe(PDFName.of('Creator'), PDFHexString)?.decodeText())
      .toBe(sourceInfo.lookupMaybe(PDFName.of('Creator'), PDFHexString)?.decodeText());
    expect(outputInfo.lookupMaybe(PDFName.of('Producer'), PDFHexString)?.decodeText())
      .toBeUndefined();
    expect(outputInfo.lookupMaybe(PDFName.of('CustomKey'), PDFHexString)?.decodeText())
      .toBe(sourceInfo.lookupMaybe(PDFName.of('CustomKey'), PDFHexString)?.decodeText());
  }
  const sourceXmp = source.catalog.lookup(PDFName.of('Metadata'), PDFStream);
  const outputXmp = output.catalog.lookup(PDFName.of('Metadata'), PDFStream);
  expect(sourceXmp).toBeInstanceOf(PDFRawStream);
  expect(outputXmp).toBeInstanceOf(PDFRawStream);
  expect((outputXmp as PDFRawStream).contents).toEqual((sourceXmp as PDFRawStream).contents);
  expect((outputXmp as PDFRawStream).contents).toEqual(XMP_PACKET);
}

function resolveObject(document: PDFDocument, value: unknown): unknown {
  return value instanceof PDFRef ? document.context.lookup(value) : value;
}

function parentTreeValue(document: PDFDocument, key: number): unknown {
  const root = document.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  const parentTree = resolveObject(document, root.get(PDFName.of('ParentTree')));
  if (!(parentTree instanceof PDFDict)) throw new Error('Parent tree is unavailable');
  const visit = (node: PDFDict): unknown => {
    const numbers = resolveObject(document, node.get(PDFName.of('Nums')));
    if (numbers instanceof PDFArray) {
      for (let index = 0; index + 1 < numbers.size(); index += 2) {
        const number = resolveObject(document, numbers.get(index));
        if (number instanceof PDFNumber && number.asNumber() === key) {
          return numbers.get(index + 1);
        }
      }
      return undefined;
    }
    const kids = resolveObject(document, node.get(PDFName.of('Kids')));
    if (!(kids instanceof PDFArray)) return undefined;
    for (const child of kids.asArray()) {
      const resolved = resolveObject(document, child);
      if (resolved instanceof PDFDict) {
        const result = visit(resolved);
        if (result !== undefined) return result;
      }
    }
    return undefined;
  };
  return visit(parentTree);
}

function structureSectionChildRoles(document: PDFDocument): string[] {
  const root = document.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  const documentElement = resolveObject(document, root.get(PDFName.of('K')));
  if (!(documentElement instanceof PDFDict)) throw new Error('Document structure is unavailable');
  const section = resolveObject(document, documentElement.get(PDFName.of('K')));
  if (!(section instanceof PDFDict)) throw new Error('Section structure is unavailable');
  const children = resolveObject(document, section.get(PDFName.of('K')));
  const rawChildren = children instanceof PDFArray ? children.asArray() : [children];
  return rawChildren.map((child) => {
    const element = resolveObject(document, child);
    if (!(element instanceof PDFDict)) throw new Error('Unexpected section child');
    return element.lookup(PDFName.of('S'), PDFName).decodeText();
  });
}

async function pdfJsSectionChildRoles(bytes: Uint8Array): Promise<string[]> {
  const loadingTask = getDocument({
    data: new Uint8Array(bytes),
    useWasm: true,
    verbosity: 0,
    disableFontFace: true,
  });
  try {
    const document = await loadingTask.promise;
    const tree = await (await document.getPage(1)).getStructTree();
    const findSection = (node: unknown): { children: readonly unknown[] } | null => {
      if (node === null || typeof node !== 'object') return null;
      const candidate = node as { role?: unknown; children?: unknown };
      if (candidate.role === 'Sect' && Array.isArray(candidate.children)) {
        return { children: candidate.children };
      }
      if (!Array.isArray(candidate.children)) return null;
      for (const child of candidate.children) {
        const found = findSection(child);
        if (found !== null) return found;
      }
      return null;
    };
    const section = findSection(tree);
    if (section === null) throw new Error('PDF.js section structure is unavailable');
    return section.children.map((child) => {
      if (child === null || typeof child !== 'object') throw new Error('Unexpected PDF.js child');
      const candidate = child as { role?: unknown; type?: unknown };
      return typeof candidate.role === 'string'
        ? candidate.role
        : `content:${String(candidate.type)}`;
    });
  } finally {
    await loadingTask.destroy();
  }
}

async function appendedPageOperations(bytes: Uint8Array) {
  const store = await ObjectStore.open(bytes, PROVISIONAL_LIMITS);
  const pageStreams = store.listPageStreams(0).filter(({ path }) =>
    path.length === 1 && path[0]?.kind === 'pageContents');
  const appended = pageStreams[pageStreams.length - 1];
  if (appended === undefined) throw new Error('Appended page stream is unavailable');
  return tokeniseContentStream(appended.decodedBytes, PROVISIONAL_LIMITS);
}

describe('positioned image PDF export', () => {
  test('exposes safe paragraph anchors for a tagged page', async () => {
    const engine = await createEngine();
    const opened = await engine.openDocument(await createTaggedParagraphPdf({
      customParagraphRole: true,
      inheritedPage: true,
      useMcr: true,
      nestedParentTree: true,
      includeObjectReference: true,
    }));
    const pageCapability = opened.imageCapabilities[0]!;

    expect(opened.imageInsertionAllowed).toBe(false);
    expect(pageCapability.kind).toBe('tagged');
    if (pageCapability.kind !== 'tagged') return;
    expect(pageCapability.anchors.map(({ role }) => role)).toEqual(['P', 'P']);
    expect(new Set(pageCapability.anchors.map(({ id }) => id)).size).toBe(2);
    expect(pageCapability.anchors.map(({ label }) => label)).toEqual(['P 1', 'P 2']);
    expect(pageCapability.anchors.every(({ id }) => /^image-anchor-v1:0:\d+:\d+:\d+:\d+$/.test(id)))
      .toBe(true);
  }, 15_000);

  test('re-resolves an anchor only for the page and source structure that created it', async () => {
    const source = await createTaggedParagraphPdf();
    const reopenedStore = await ObjectStore.open(source, PROVISIONAL_LIMITS);
    const engine = await createEngine();
    const opened = await engine.openDocument(source);
    const pageCapability = opened.imageCapabilities[0]!;
    expect(pageCapability.kind).toBe('tagged');
    if (pageCapability.kind !== 'tagged') return;
    const anchor = pageCapability.anchors[0]!;

    expect(resolveReadingAnchor(reopenedStore, 0, anchor.id)).toMatchObject({
      pageIndex: 0,
      parentRef: expect.any(Object),
      siblingRef: expect.any(Object),
    });
    expect(resolveReadingAnchor(reopenedStore, 1, anchor.id)).toBeNull();
  }, 15_000);

  test('writes meaningful figures and artifacts in placement order and independently reopens them', async () => {
    const sourceBytes = await createTaggedParagraphPdf({ includeObjectReference: true });
    const sourceCopy = sourceBytes.slice();
    const image = quadrantPng();
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const capability = opened.imageCapabilities[0]!;
    expect(capability.kind).toBe('tagged');
    if (capability.kind !== 'tagged') return;
    const anchorId = capability.anchors[0]!.id;
    const placements: readonly TestPlacement[] = [
      {
        pageIndex: 0,
        bounds: { x: 12, y: 18, width: 32, height: 28 },
        format: 'png',
        bytes: image,
        accessibility: { kind: 'meaningful', alt: '温度の変化 — café', anchorId, side: 'after' },
      },
      {
        pageIndex: 0,
        bounds: { x: 55, y: 18, width: 32, height: 28 },
        format: 'png',
        bytes: image,
        accessibility: { kind: 'decorative' },
      },
      {
        pageIndex: 0,
        bounds: { x: 98, y: 18, width: 32, height: 28 },
        format: 'png',
        bytes: image,
        accessibility: { kind: 'meaningful', alt: '第二の図', anchorId, side: 'after' },
      },
    ];

    const outputBytes = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      placements,
    ));
    const source = await PDFDocument.load(sourceBytes, { updateMetadata: false });
    const output = await PDFDocument.load(outputBytes, { updateMetadata: false });
    const sourceParent = resolveObject(source, parentTreeValue(source, 0));
    const outputParent = resolveObject(output, parentTreeValue(output, 0));
    const annotationSource = resolveObject(source, parentTreeValue(source, 1));
    const annotationOutput = resolveObject(output, parentTreeValue(output, 1));

    expect(sourceBytes).toEqual(sourceCopy);
    expect(structureSectionChildRoles(source)).toEqual(['P', 'P', 'Link']);
    expect(structureSectionChildRoles(output)).toEqual(['P', 'Figure', 'Figure', 'P', 'Link']);
    expect(await pdfJsSectionChildRoles(outputBytes)).toEqual(['P', 'Figure', 'Figure', 'P']);
    expect(sourceParent).toBeInstanceOf(PDFArray);
    expect(outputParent).toBeInstanceOf(PDFArray);
    if (!(sourceParent instanceof PDFArray) || !(outputParent instanceof PDFArray)) return;
    expect(outputParent.size()).toBe(4);
    expect(outputParent.get(0).toString()).toBe(sourceParent.get(0).toString());
    expect(outputParent.get(1).toString()).toBe(sourceParent.get(1).toString());
    for (const [index, expectedAlt] of [
      [2, '温度の変化 — café'],
      [3, '第二の図'],
    ] as const) {
      const figureReference = outputParent.get(index);
      expect(figureReference).toBeInstanceOf(PDFRef);
      if (!(figureReference instanceof PDFRef)) return;
      const figure = output.context.lookup(figureReference, PDFDict);
      expect(figure.lookup(PDFName.of('S'), PDFName).decodeText()).toBe('Figure');
      expect(figure.lookup(PDFName.of('K'), PDFNumber).asNumber()).toBe(index);
      expect(figure.lookup(PDFName.of('Alt'), PDFString, PDFHexString).decodeText()).toBe(expectedAlt);
      const figureParent = figure.get(PDFName.of('P'));
      expect(figureParent).toBeInstanceOf(PDFRef);
      if (!(figureParent instanceof PDFRef)) return;
      expect(output.context.lookup(figureParent, PDFDict)
        .lookup(PDFName.of('S'), PDFName).decodeText()).toBe('Sect');
      expect(figure.get(PDFName.of('Pg'))?.toString()).toBe(output.getPage(0).ref.toString());
    }
    expect(annotationOutput?.toString()).toBe(annotationSource?.toString());

    const operations = await appendedPageOperations(outputBytes);
    expect(operations.map(({ operator }) => operator)).toEqual([
      'BDC', 'q', 'cm', 'Do', 'Q', 'EMC',
      'BMC', 'q', 'cm', 'Do', 'Q', 'EMC',
      'BDC', 'q', 'cm', 'Do', 'Q', 'EMC',
    ]);
    expect(operations[0]?.operands[1]).toMatchObject({
      kind: 'dictionary',
      entries: [[{ kind: 'name', value: 'MCID' }, { kind: 'number', value: 2 }]],
    });
    expect(operations[6]?.operands[0]).toMatchObject({ kind: 'name', value: 'Artifact' });
    expect(operations[12]?.operands[1]).toMatchObject({
      kind: 'dictionary',
      entries: [[{ kind: 'name', value: 'MCID' }, { kind: 'number', value: 3 }]],
    });
    expect(output.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.entries())
      .toHaveLength(1);
    const rendered = await renderPage(outputBytes);
    for (const placement of placements) expectImageCorners(rendered, placement.bounds);
  }, 25_000);

  test('keeps the tagged structure and parent tree unchanged for artifact-only insertion', async () => {
    const sourceBytes = await createTaggedParagraphPdf();
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const outputBytes = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 12, y: 18, width: 32, height: 28 },
        format: 'png',
        bytes: quadrantPng(),
        accessibility: { kind: 'decorative' },
      }],
    ));
    const source = await PDFDocument.load(sourceBytes, { updateMetadata: false });
    const output = await PDFDocument.load(outputBytes, { updateMetadata: false });
    const sourceParent = resolveObject(source, parentTreeValue(source, 0));
    const outputParent = resolveObject(output, parentTreeValue(output, 0));

    expect(structureSectionChildRoles(output)).toEqual(structureSectionChildRoles(source));
    expect(await pdfJsSectionChildRoles(outputBytes)).toEqual(await pdfJsSectionChildRoles(sourceBytes));
    expect(sourceParent).toBeInstanceOf(PDFArray);
    expect(outputParent).toBeInstanceOf(PDFArray);
    if (!(sourceParent instanceof PDFArray) || !(outputParent instanceof PDFArray)) return;
    expect(outputParent.size()).toBe(sourceParent.size());
    expect(outputParent.asArray().map(String)).toEqual(sourceParent.asArray().map(String));
    expect((await appendedPageOperations(outputBytes)).map(({ operator }) => operator)).toEqual([
      'BMC', 'q', 'cm', 'Do', 'Q', 'EMC',
    ]);
  }, 20_000);

  test('allows decorative export on an inspectable tagged page with no safe anchors', async () => {
    const sourceBytes = await createTaggedParagraphPdf({ noSafeAnchorParent: true });
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const capability = opened.imageCapabilities[0]!;

    expect(capability).toEqual({ kind: 'tagged', anchors: [] });
    const outputBytes = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 12, y: 18, width: 32, height: 28 },
        format: 'png',
        bytes: quadrantPng(),
        accessibility: { kind: 'decorative' },
      }],
    ));
    const source = await PDFDocument.load(sourceBytes, { updateMetadata: false });
    const output = await PDFDocument.load(outputBytes, { updateMetadata: false });
    const sourceParent = resolveObject(source, parentTreeValue(source, 0));
    const outputParent = resolveObject(output, parentTreeValue(output, 0));

    expect(sourceParent).toBeInstanceOf(PDFArray);
    expect(outputParent).toBeInstanceOf(PDFArray);
    if (!(sourceParent instanceof PDFArray) || !(outputParent instanceof PDFArray)) return;
    expect(outputParent.asArray().map(String)).toEqual(sourceParent.asArray().map(String));
    expect((await appendedPageOperations(outputBytes)).map(({ operator }) => operator)).toEqual([
      'BMC', 'q', 'cm', 'Do', 'Q', 'EMC',
    ]);
  }, 20_000);

  test('rejects meaningful insertion when an inspectable tagged page has no anchor', async () => {
    const engine = await createEngine();
    const opened = await engine.openDocument(
      await createTaggedParagraphPdf({ noSafeAnchorParent: true }),
    );
    const capability = opened.imageCapabilities[0]!;
    expect(capability).toEqual({ kind: 'tagged', anchors: [] });

    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 12, y: 18, width: 32, height: 28 },
        format: 'png',
        bytes: quadrantPng(),
        accessibility: {
          kind: 'meaningful',
          alt: 'A useful description',
          anchorId: 'no-safe-anchor',
          side: 'after',
        },
      }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
  }, 20_000);

  test('rejects missing or malformed accessibility and unresolved or mismatched positions', async () => {
    const engine = await createEngine();
    const sourceBytes = await createTaggedParagraphPdf();
    const opened = await engine.openDocument(sourceBytes);
    const capability = opened.imageCapabilities[0]!;
    expect(capability.kind).toBe('tagged');
    if (capability.kind !== 'tagged') return;
    const imagePlacement: TestPlacement = {
      pageIndex: 0,
      bounds: { x: 12, y: 18, width: 32, height: 28 },
      format: 'png',
      bytes: quadrantPng(),
    };
    const meaningful = {
      kind: 'meaningful' as const,
      alt: 'A graph',
      anchorId: capability.anchors[0]!.id,
      side: 'after' as const,
    };

    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [imagePlacement],
    )).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCUMENT' });
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{ ...imagePlacement, accessibility: { ...meaningful, alt: ' \n\t ' } }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        ...imagePlacement,
        accessibility: { kind: 'unknown' } as unknown as ImageAccessibility,
      }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{ ...imagePlacement, accessibility: { ...meaningful, anchorId: 'stale-anchor' } }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });

    const twoPages = await engine.openDocument(await createTwoPageTaggedPdf());
    const firstPage = twoPages.imageCapabilities[0]!;
    expect(firstPage.kind).toBe('tagged');
    if (firstPage.kind !== 'tagged') return;
    await expect(engine.exportPositionedImages(
      twoPages.documentId,
      twoPages.revision,
      [{
        ...imagePlacement,
        pageIndex: 1,
        accessibility: {
          kind: 'meaningful',
          alt: 'An image on the wrong page',
          anchorId: firstPage.anchors[0]!.id,
          side: 'after',
        },
      }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
  }, 20_000);

  test('uses a short local ActualText excerpt in anchor labels when present', async () => {
    const engine = await createEngine();
    const opened = await engine.openDocument(await createTaggedParagraphPdf({ paragraphActualText: true }));
    const pageCapability = opened.imageCapabilities[0]!;

    expect(pageCapability.kind).toBe('tagged');
    if (pageCapability.kind !== 'tagged') return;
    expect(pageCapability.anchors.map(({ label }) => label)).toEqual([
      'P 1: First paragraph excerpt',
      'P 2: Second paragraph excerpt',
    ]);
  }, 15_000);

  test('accepts a known PDF structure role nested within a paragraph', async () => {
    const engine = await createEngine();
    const opened = await engine.openDocument(await createTaggedParagraphPdf({ inlineStrong: true }));
    const pageCapability = opened.imageCapabilities[0]!;

    expect(pageCapability.kind).toBe('tagged');
    if (pageCapability.kind !== 'tagged') return;
    expect(pageCapability.anchors.map(({ role }) => role)).toEqual(['P', 'P']);
  }, 15_000);

  test('returns page anchors in the structure tree reading order', async () => {
    const engine = await createEngine();
    const opened = await engine.openDocument(await createTaggedParagraphPdf({
      directHeadingAfterSection: true,
    }));
    const pageCapability = opened.imageCapabilities[0]!;

    expect(pageCapability.kind).toBe('tagged');
    if (pageCapability.kind !== 'tagged') return;
    expect(pageCapability.anchors.map(({ role }) => role)).toEqual(['P', 'P', 'H1']);
  }, 15_000);

  test('returns independent capabilities and ids for each target page', async () => {
    const engine = await createEngine();
    const opened = await engine.openDocument(await createTwoPageTaggedPdf());

    expect(opened.imageCapabilities).toHaveLength(2);
    expect(opened.imageCapabilities.map(({ kind }) => kind)).toEqual(['tagged', 'tagged']);
    const first = opened.imageCapabilities[0]!;
    const second = opened.imageCapabilities[1]!;
    expect(first.kind).toBe('tagged');
    expect(second.kind).toBe('tagged');
    if (first.kind !== 'tagged' || second.kind !== 'tagged') return;
    expect(first.anchors.map(({ role }) => role)).toEqual(['P']);
    expect(second.anchors.map(({ role }) => role)).toEqual(['P']);
    expect(first.anchors[0]?.id).not.toBe(second.anchors[0]?.id);
  }, 15_000);

  test.each([
    ['a mismatched MCID parent-tree entry', { mismatchParentTree: true }],
    ['a cyclic structure branch', { cyclicStructure: true }],
    ['conflicting parent-tree keys', { duplicateParentTreeKey: true }],
    ['a missing page parent-tree key', { includeObjectReference: true, missingPageMapping: true }],
  ] as const)('keeps opening available but blocks %s', async (_label, options) => {
    const engine = await createEngine();
    const opened = await engine.openDocument(await createTaggedParagraphPdf(options));

    expect(opened.imageInsertionAllowed).toBe(false);
    expect(opened.imageCapabilities).toHaveLength(1);
    expect(opened.imageCapabilities[0]).toMatchObject({ kind: 'blocked' });
  }, 15_000);

  test('blocks anchor inspection when structure traversal exceeds the configured depth', async () => {
    const engine = await createEngine(true, {
      ...PROVISIONAL_LIMITS,
      maxNestingDepth: 1,
    });
    const opened = await engine.openDocument(await createTaggedParagraphPdf());

    expect(opened.imageCapabilities[0]).toMatchObject({ kind: 'blocked' });
  }, 15_000);

  test('exports an image-only document without creating Info metadata', async () => {
    const sourceBytes = await createSourcePdf({ info: false });
    const sourceCopy = sourceBytes.slice();
    const image = quadrantPng();
    const placement: TestPlacement = {
      pageIndex: 0,
      bounds: { x: 20, y: 30, width: 40, height: 30 },
      format: 'png',
      bytes: image,
    };
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    expect(opened.imageInsertionAllowed).toBe(true);
    expect(opened.imageCapabilities).toEqual([{ kind: 'plain' }]);

    const exported = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [placement],
    ));

    expect(sourceBytes).toEqual(sourceCopy);
    await assertMetadataPreserved(sourceCopy, exported, false);
    const reopened = await PDFDocument.load(exported, { updateMetadata: false });
    expect(reopened.getPageCount()).toBe(1);
    expect(reopened.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.entries().length)
      .toBe(1);
  }, 15_000);

  test('maps asymmetric images through offset crop, rotation and UserUnit, preserving text and outside pixels', async () => {
    const sourceBytes = await createSourcePdf({ rotatedCropped: true, text: true, info: true });
    const image = quadrantPng();
    const placements: readonly TestPlacement[] = [
      { pageIndex: 0, bounds: { x: 10, y: 20, width: 40, height: 30 }, format: 'png', bytes: image },
      { pageIndex: 0, bounds: { x: 70, y: 95, width: 24, height: 18 }, format: 'png', bytes: image },
    ];
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const first = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      placements,
    ));
    const second = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      placements,
    ));

    expect(second).toEqual(first);
    await assertMetadataPreserved(sourceBytes, first, true);
    const [sourcePolicy, outputPolicy] = await Promise.all([
      ObjectStore.open(sourceBytes, PROVISIONAL_LIMITS).then(detectDocumentPolicy),
      ObjectStore.open(first, PROVISIONAL_LIMITS).then(detectDocumentPolicy),
    ]);
    expect(sourcePolicy.pdfA).toEqual({
      observed: true,
      confidence: 'metadata',
      identifier: 'PDF/A-2B',
    });
    expect(outputPolicy).toEqual(sourcePolicy);
    const reopened = await PDFDocument.load(first, { updateMetadata: false });
    expect(reopened.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.entries().length)
      .toBe(1);
    const [sourceRender, outputRender] = await Promise.all([
      renderPage(sourceBytes),
      renderPage(first),
    ]);
    expect(outputRender.text).toBe(sourceRender.text);
    expect(outputRender.text).toContain('Keep this text');
    for (const placement of placements) expectImageCorners(outputRender, placement.bounds);
    expectPixelsOutsidePlacementsPreserved(sourceRender, outputRender, placements);
  }, 20_000);

  test('embeds JPEG bytes as PDF content', async () => {
    const sourceBytes = await createSourcePdf();
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const jpeg: TestPlacement = {
      pageIndex: 0,
      bounds: { x: 15, y: 25, width: 64, height: 64 },
      format: 'jpeg',
      bytes: quadrantJpeg(),
    };

    const exported = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [jpeg],
    ));
    const reopened = await PDFDocument.load(exported, { updateMetadata: false });

    expect(reopened.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.entries().length)
      .toBe(1);
    expect((await renderPage(exported)).width).toBeGreaterThan(0);
  }, 15_000);

  test('keeps a fully transparent image valid when it has no raster-visible pixels', async () => {
    const sourceBytes = await createSourcePdf();
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const exported = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 20, y: 30, width: 40, height: 30 },
        format: 'png',
        bytes: transparentPng(),
      }],
    ));

    expect(exported.byteLength).toBeGreaterThan(sourceBytes.byteLength);
    expect((await renderPage(exported)).rgba).toEqual((await renderPage(sourceBytes)).rgba);
  }, 15_000);

  test.each([
    ['a marked structure tree', { tagged: true }],
    ['PDF/UA metadata', { pdfUa: true }],
  ] as const)('rejects untagged image content in %s documents', async (_label, options) => {
    const sourceBytes = await createSourcePdf(options);
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    expect(opened.imageInsertionAllowed).toBe(false);
    expect(opened.imageCapabilities[0]).toMatchObject({ kind: 'blocked' });

    const failure = await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 20, y: 30, width: 40, height: 30 },
        format: 'png',
        bytes: quadrantPng(),
      }],
    ).then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'UNSUPPORTED_DOCUMENT',
      message: expect.stringContaining('tagged or PDF/UA'),
    });
  }, 15_000);

  test('continues to allow text replacement in tagged documents', async () => {
    const sourceBytes = await createSourcePdf({ tagged: true, text: true });
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const span = (await engine.analysePage(opened.documentId, opened.revision, 0))
      .spans.find(({ unicode }) => unicode?.includes('Keep this text'));
    expect(span).toBeDefined();
    const key = spanAddressKey(span!.address);
    const preview = await engine.previewReplacement(
      opened.documentId,
      opened.revision,
      key,
      'Keep edited text',
      true,
    );
    expect(preview.canApply).toBe(true);
    const applied = await engine.applyReplacement(
      opened.documentId,
      opened.revision,
      key,
      'Keep edited text',
      true,
      preview.preconditions,
    );
    const validated = await engine.validateCandidate(
      opened.documentId,
      opened.revision,
      applied.candidateId,
    );

    expect(validated.valid).toBe(true);
    expect(engine.exportDocument(
      opened.documentId,
      validated.revision,
      applied.candidateHash,
    )).toBeInstanceOf(ArrayBuffer);
  }, 20_000);

  test.each(['omitted', 'misplaced'] as const)(
    'rejects %s drawing operations even when pixel validation accepts the target',
    async (tampering) => {
      const sourceBytes = await createSourcePdf();
      const engine = await createEngine();
      const opened = await engine.openDocument(sourceBytes);
      const originalPushOperators = PDFPage.prototype.pushOperators;
      const sabotage = vi.spyOn(PDFPage.prototype, 'pushOperators');
      sabotage.mockImplementation(function (
        this: PDFPage,
        ...operators: Parameters<PDFPage['pushOperators']>
      ) {
        const altered = tampering === 'omitted'
          ? operators.filter((_operator, index) => index !== 2)
          : operators.map((operator) => operator.toString().trim().endsWith(' cm')
            ? concatTransformationMatrix(1, 0, 0, 1, 999, 999)
            : operator);
        return originalPushOperators.apply(this, altered);
      });

      try {
        const failure = await engine.exportPositionedImages(
          opened.documentId,
          opened.revision,
          [{
            pageIndex: 0,
            bounds: { x: 20, y: 30, width: 40, height: 30 },
            format: 'png',
            bytes: quadrantPng(),
          }],
        ).then(() => null, (error: unknown) => error);
        expect(failure).toMatchObject({ code: 'VALIDATION_FAILURE' });
      } finally {
        sabotage.mockRestore();
      }
    },
  );

  test('isolates added XObject resources from untouched pages sharing inherited resources', async () => {
    const sourceBytes = await createPdfWithSharedPageResources();
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const output = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 20, y: 20, width: 40, height: 30 },
        format: 'png',
        bytes: quadrantPng(),
      }],
    ));
    const reopened = await PDFDocument.load(output, { updateMetadata: false });
    const firstXObjects = reopened.getPage(0).node.Resources()
      ?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.entries().length ?? 0;
    const secondXObjects = reopened.getPage(1).node.Resources()
      ?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.entries().length ?? 0;

    expect(firstXObjects).toBe(1);
    expect(secondXObjects).toBe(0);
  }, 15_000);

  test('exports the latest validated text revision with its image placement', async () => {
    const sourceBytes = new Uint8Array(await readFile('fixtures/generated/01-simple-tj.pdf'));
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const page = await engine.analysePage(opened.documentId, opened.revision, 0);
    const span = page.spans.find(({ unicode }) => unicode === 'Target 01')!;
    const spanKey = spanAddressKey(span.address);
    const preview = await engine.previewReplacement(
      opened.documentId,
      opened.revision,
      spanKey,
      'Edited 01',
      true,
    );
    const applied = await engine.applyReplacement(
      opened.documentId,
      opened.revision,
      spanKey,
      'Edited 01',
      true,
      preview.preconditions,
    );
    const checked = await engine.validateCandidate(opened.documentId, opened.revision, applied.candidateId);
    const output = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      checked.revision,
      [{
        pageIndex: 0,
        bounds: { x: 300, y: 300, width: 20, height: 20 },
        format: 'png',
        bytes: quadrantPng(),
      }],
    ));
    const reopened = await PDFDocument.load(output, { updateMetadata: false });

    expect(await (await engine.analysePage(opened.documentId, checked.revision, 0))
      .spans.map(({ unicode }) => unicode)).toContain('Edited 01');
    expect(reopened.getPageCount()).toBe(1);
    expect(output).not.toEqual(sourceBytes);
  }, 20_000);

  test('rejects malformed image bytes and invalid placement geometry', async () => {
    const sourceBytes = await createSourcePdf();
    const engine = await createEngine();
    const opened = await engine.openDocument(sourceBytes);
    const invalidImage: TestPlacement = {
      pageIndex: 0,
      bounds: { x: 1, y: 2, width: 30, height: 20 },
      format: 'png',
      bytes: Uint8Array.of(1, 2, 3),
    };
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [invalidImage],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        ...invalidImage,
        bytes: quadrantPng().slice(0, 24),
      }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });

    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{ ...invalidImage, bytes: quadrantPng(), bounds: { ...invalidImage.bounds, width: 0 } }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        ...invalidImage,
        bytes: quadrantPng(),
        bounds: null as unknown as TestPlacement['bounds'],
      }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });
    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{ ...invalidImage, bytes: quadrantPng(), pageIndex: 1 }],
    )).rejects.toMatchObject({ code: 'MALFORMED_INPUT' });

    const invalidPageEngine = await createEngine();
    const invalidPage = await invalidPageEngine.openDocument(
      await createSourcePdf({ invalidRotation: true }),
    );
    await expect(invalidPageEngine.exportPositionedImages(
      invalidPage.documentId,
      invalidPage.revision,
      [{ ...invalidImage, bytes: quadrantPng() }],
    )).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCUMENT' });
  }, 15_000);

  test('checks per-image and aggregate pixel limits before embedding', async () => {
    const sourceBytes = await createSourcePdf();
    const imageBytes = quadrantPng();
    const perImageLimitedEngine = await createEngine(true, {
      ...PROVISIONAL_LIMITS,
      maxImagePixels: 500,
    });
    const perImageSession = await perImageLimitedEngine.openDocument(sourceBytes);
    const placement: TestPlacement = {
      pageIndex: 0,
      bounds: { x: 10, y: 20, width: 30, height: 20 },
      format: 'png',
      bytes: imageBytes,
    };
    await expect(perImageLimitedEngine.exportPositionedImages(
      perImageSession.documentId,
      perImageSession.revision,
      [placement],
    )).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      details: { resource: 'imagePixels', limit: 500, observedPixels: 1024 },
    });

    const aggregateLimitedEngine = await createEngine(true, {
      ...PROVISIONAL_LIMITS,
      maxImagePixels: 1500,
    });
    const aggregateSession = await aggregateLimitedEngine.openDocument(sourceBytes);
    await expect(aggregateLimitedEngine.exportPositionedImages(
      aggregateSession.documentId,
      aggregateSession.revision,
      [placement, { ...placement, bounds: { ...placement.bounds, x: 50 } }],
    )).resolves.toBeInstanceOf(ArrayBuffer);
    await expect(aggregateLimitedEngine.exportPositionedImages(
      aggregateSession.documentId,
      aggregateSession.revision,
      [
        placement,
        { ...placement, bounds: { ...placement.bounds, x: 50 }, bytes: quadrantPng(200) },
      ],
    )).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      details: { resource: 'imagePixels', limit: 1500, observedPixels: 2048 },
    });
  }, 15_000);

  test('rejects image bytes when runtime PDF.js validation fails', async () => {
    const sourceBytes = await createSourcePdf();
    const engine = await createEngine(true, PROVISIONAL_LIMITS, false);
    const opened = await engine.openDocument(sourceBytes);

    await expect(engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 10, y: 20, width: 30, height: 20 },
        format: 'png',
        bytes: quadrantPng(),
      }],
    )).rejects.toMatchObject({ code: 'VALIDATION_FAILURE' });
  }, 15_000);

  test('does not include an unvalidated pending text candidate in image export', async () => {
    const sourceBytes = new Uint8Array(await readFile('fixtures/generated/01-simple-tj.pdf'));
    const engine = await createEngine(false);
    const opened = await engine.openDocument(sourceBytes);
    const span = (await engine.analysePage(opened.documentId, opened.revision, 0)).spans
      .find(({ unicode }) => unicode === 'Target 01')!;
    const spanKey = spanAddressKey(span.address);
    const preview = await engine.previewReplacement(
      opened.documentId,
      opened.revision,
      spanKey,
      'Rejected edit',
      true,
    );
    const applied = await engine.applyReplacement(
      opened.documentId,
      opened.revision,
      spanKey,
      'Rejected edit',
      true,
      preview.preconditions,
    );
    const rejected = await engine.validateCandidate(opened.documentId, opened.revision, applied.candidateId);
    expect(rejected.valid).toBe(false);
    const exported = new Uint8Array(await engine.exportPositionedImages(
      opened.documentId,
      opened.revision,
      [{
        pageIndex: 0,
        bounds: { x: 300, y: 300, width: 20, height: 20 },
        format: 'png',
        bytes: quadrantPng(),
      }],
    ));
    const reopened = await PDFDocument.load(exported, { updateMetadata: false });

    expect(reopened.getPageCount()).toBe(1);
    expect((await engine.analysePage(opened.documentId, opened.revision, 0)).spans
      .map(({ unicode }) => unicode)).toContain('Target 01');
    const text = (await renderPage(exported)).text;
    expect(text).toContain('Target 01');
    expect(text).not.toContain('Rejected edit');
  }, 20_000);
});
