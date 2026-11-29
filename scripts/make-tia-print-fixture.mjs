import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsPDF } from 'jspdf';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const outputPath = join(repoRoot, 'tests', 'fixtures', 'tia', 'MotorCtrlB-print.pdf');

const LEFT_RAIL = 18;
const RIGHT_RAIL = 192;
const MAX_BYTES = 200 * 1024;
const FIXED_CREATION_DATE = "D:20260101000000+08'00'";
const FIXED_FILE_ID = '00112233445566778899AABBCCDDEEFF';

const ink = [20, 20, 20];
const mutedInk = [82, 82, 82];

function assertAscii(value) {
  if (!/^[\x20-\x7E]*$/.test(value)) {
    throw new Error(`Fixture text must be printable ASCII: ${JSON.stringify(value)}`);
  }
}

function makePdf() {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
    compress: true,
    putOnlyUsedFonts: true,
  });

  doc.setProperties({
    title: 'MotorCtrlB TIA print fixture',
    subject: 'Two-page LadderLab TIA print PDF test fixture',
    author: 'LadderLab',
    creator: 'scripts/make-tia-print-fixture.mjs',
  });
  doc.setCreationDate(FIXED_CREATION_DATE);
  doc.setFileId(FIXED_FILE_ID);

  function text(value, x, y, options = {}) {
    assertAscii(value);
    const {
      size = 3.2,
      style = 'normal',
      align = 'left',
      color = ink,
    } = options;
    doc.setFont('helvetica', style);
    doc.setFontSize(size);
    doc.setTextColor(...color);
    doc.text(value, x, y, { align });
  }

  function line(x1, y1, x2, y2, width = 0.35, color = ink) {
    doc.setDrawColor(...color);
    doc.setLineWidth(width);
    doc.line(x1, y1, x2, y2);
  }

  function box(x, y, width, height, strokeWidth = 0.45) {
    doc.setDrawColor(...ink);
    doc.setFillColor(255, 255, 255);
    doc.setLineWidth(strokeWidth);
    doc.rect(x, y, width, height, 'FD');
  }

  function networkHeader(number, note, y) {
    text(`Network ${number}`, LEFT_RAIL, y, { size: 4.2, style: 'bold' });
    text(note, LEFT_RAIL + 30, y, { size: 2.8, color: mutedInk });
    line(LEFT_RAIL, y + 2.2, RIGHT_RAIL, y + 2.2, 0.25, mutedInk);
  }

  function rails(yTop, yBottom) {
    line(LEFT_RAIL, yTop, LEFT_RAIL, yBottom, 0.7);
    line(RIGHT_RAIL, yTop, RIGHT_RAIL, yBottom, 0.7);
  }

  function noContact(centerX, y, label) {
    line(centerX - 10, y, centerX - 2, y);
    line(centerX - 2, y - 4.5, centerX - 2, y + 4.5, 0.55);
    line(centerX + 2, y - 4.5, centerX + 2, y + 4.5, 0.55);
    line(centerX + 2, y, centerX + 10, y);
    text(label, centerX, y - 5.7, { size: 2.55, align: 'center' });
  }

  function ncContact(centerX, y, label) {
    noContact(centerX, y, label);
    line(centerX - 2.8, y + 4.3, centerX + 2.8, y - 4.3, 0.45);
  }

  function coil(centerX, y, label) {
    text('( )', centerX, y + 1.15, { size: 5.5, align: 'center' });
    text(label, centerX, y + 7.2, { size: 2.55, align: 'center' });
  }

  function timerBox(x, y, width, height) {
    box(x, y, width, height);
    line(x, y + 8, x + width, y + 8, 0.25, mutedInk);
    line(x, y + height - 9, x + width, y + height - 9, 0.25, mutedInk);

    text('TON', x + 3, y + 5.4, { size: 5.6, style: 'bold' });
    text('T1', x + width - 3, y + 5.2, { size: 2.8, align: 'right' });
    text('IN', x + 3, y + 13, { size: 2.8 });
    text('PT', x + 3, y + height - 3, { size: 2.8 });
    text('Q', x + width - 3, y + 13, { size: 2.8, align: 'right' });
    text('ET', x + width - 3, y + height - 3, { size: 2.8, align: 'right' });
    text('IEC_TIMER', x + width / 2, y + height / 2 + 1, {
      size: 2.35,
      align: 'center',
      color: mutedInk,
    });
  }

  function compareBox(x, y, width, height) {
    box(x, y, width, height);
    line(x, y + 9, x + width, y + 9, 0.3, mutedInk);
    text('CMP >=', x + 3, y + 6, { size: 5.4, style: 'bold' });
    text('IN1', x + 3, y + 15, { size: 2.8 });
    text('MW10', x + 3, y + 22, { size: 3.1 });
    text('IN2', x + 3, y + 30, { size: 2.8 });
    text('10', x + 3, y + 37, { size: 3.1 });
    text('BOOL', x + width - 3, y + 15, { size: 2.5, align: 'right' });
    text('Q', x + width - 3, y + 22, { size: 3.1, align: 'right' });
  }

  function moveBox(x, y, width, height) {
    box(x, y, width, height);
    line(x, y + 9, x + width, y + 9, 0.3, mutedInk);
    text('MOVE', x + 3, y + 6, { size: 5.6, style: 'bold' });
    text('EN', x + 3, y + 15, { size: 2.7 });
    text('ENO', x + width - 3, y + 15, { size: 2.7, align: 'right' });
    line(x, y + 28, x + width, y + 28, 0.25, mutedInk);
    text('IN', x + 3, y + 35, { size: 2.7 });
    text('OUT', x + width - 3, y + 35, { size: 2.7, align: 'right' });
    text('MW20', x + 3, y + 42, { size: 3.2 });
    text('MW30', x + width - 3, y + 42, { size: 3.2, align: 'right' });
  }

  // Page 1: block title plus three networks.
  text('MotorCtrlB [FC2]', 16, 16, { size: 14, style: 'bold' });
  text('LadderLabCompare', 16, 23.2, { size: 3.2 });
  text('Page 1/2', 194, 16, { size: 3.2, align: 'right' });
  line(16, 26.5, 194, 26.5, 0.35);

  networkHeader(1, 'START / STOP LATCH', 34);
  rails(40, 72);

  const n1Main = 58;
  const n1Upper = 47;
  const n1Lower = 69;
  line(LEFT_RAIL, n1Main, 36, n1Main);
  ncContact(46, n1Main, 'I0.1 STOP');
  line(56, n1Main, 66, n1Main);
  line(66, n1Upper, 66, n1Lower);
  line(66, n1Upper, 77, n1Upper);
  noContact(87, n1Upper, 'I0.0 START');
  line(97, n1Upper, 112, n1Upper);
  line(112, n1Upper, 112, n1Lower);
  line(66, n1Lower, 77, n1Lower);
  noContact(87, n1Lower, 'M10.0 RUN');
  line(97, n1Lower, 112, n1Lower);
  line(112, n1Main, 154, n1Main);
  coil(160, n1Main, 'Q0.0 MOTOR');
  line(166, n1Main, RIGHT_RAIL, n1Main);
  text('PARALLEL SEAL-IN BRANCH', LEFT_RAIL, 77, { size: 2.7, color: mutedInk });

  networkHeader(2, 'ON-DELAY TIMER', 89);
  rails(95, 143);

  const n2Main = 119;
  line(LEFT_RAIL, n2Main, 36, n2Main);
  noContact(46, n2Main, 'I0.0 RUN');
  line(56, n2Main, 68, n2Main);
  timerBox(68, 101, 58, 36);
  line(126, n2Main, 154, n2Main);
  coil(160, n2Main, 'Q0.1 TIMER DONE');
  line(166, n2Main, RIGHT_RAIL, n2Main);
  text('PT = T#2s', 68, 98, { size: 2.9 });
  text('TON BOX WITH IN / PT / Q / ET PINS', LEFT_RAIL, 149, {
    size: 2.7,
    color: mutedInk,
  });

  networkHeader(3, 'LIMIT COMPARISON', 162);
  rails(168, 254);

  const n3Main = 212;
  line(LEFT_RAIL, n3Main, 36, n3Main);
  noContact(46, n3Main, 'T1.Q');
  line(56, n3Main, 70, n3Main);
  compareBox(70, 188, 66, 43);
  line(136, n3Main, 154, n3Main);
  coil(160, n3Main, 'Q0.2 HIGH');
  line(166, n3Main, RIGHT_RAIL, n3Main);
  text('COMPARE BOX: MW10 >= 10', LEFT_RAIL, 246, {
    size: 2.7,
    color: mutedInk,
  });
  text('Motor control print fixture', LEFT_RAIL, 286, {
    size: 2.6,
    color: mutedInk,
  });

  // Page 2 deliberately has no block title so importers must carry it forward.
  doc.addPage('a4', 'portrait');
  text('Page 2/2', 194, 16, { size: 3.2, align: 'right' });
  line(16, 20, 194, 20, 0.35);
  networkHeader(4, 'DATA TRANSFER', 34);
  rails(40, 238);

  const n4Main = 102;
  line(LEFT_RAIL, n4Main, 36, n4Main);
  noContact(46, n4Main, 'I0.4 AUTO');
  line(56, n4Main, 70, n4Main);
  moveBox(70, 78, 70, 48);
  line(140, n4Main, 154, n4Main);
  coil(160, n4Main, 'Q0.3 DATA VALID');
  line(166, n4Main, RIGHT_RAIL, n4Main);
  text('MOVE BOX: MW20 -> MW30', LEFT_RAIL, 78, {
    size: 2.8,
    color: mutedInk,
  });

  const n4Second = 174;
  line(LEFT_RAIL, n4Second, 36, n4Second);
  ncContact(46, n4Second, 'I0.5 RESET');
  line(56, n4Second, 154, n4Second);
  coil(160, n4Second, 'Q0.4 READY');
  line(166, n4Second, RIGHT_RAIL, n4Second);
  text('MOVE ENABLE AND RESET OUTPUTS', LEFT_RAIL, 230, {
    size: 2.7,
    color: mutedInk,
  });
  text('Continued LAD print without a block title', LEFT_RAIL, 286, {
    size: 2.6,
    color: mutedInk,
  });

  if (doc.getNumberOfPages() !== 2) {
    throw new Error(`Expected 2 PDF pages, received ${doc.getNumberOfPages()}`);
  }

  const bytes = Buffer.from(doc.output('arraybuffer'));
  if (bytes.byteLength >= MAX_BYTES) {
    throw new Error(`Generated PDF is too large: ${bytes.byteLength} bytes`);
  }

  return bytes;
}

const pdfBytes = makePdf();
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, pdfBytes);

console.log(`Wrote ${outputPath}`);
console.log(`Bytes: ${pdfBytes.byteLength}`);
