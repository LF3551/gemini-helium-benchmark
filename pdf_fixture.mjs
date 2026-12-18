/**
 * Deterministic 2-page raw PDF generator (zero external dependencies).
 *
 * Page 1: Quarterly Regional Latency Report with a vector-drawn bar chart whose exact peak bar height
 *         is drawn graphically (us-east = 40px, eu-west = 190px [tallest bar, 3.8x us-east], ap-south = 90px)
 *         while the text layer only names the regions along the X-axis without stating which bar is tallest.
 * Page 2: Dense Settlement Appendix containing small 4.5pt monospace audit records, including target
 *         settlement batch BATCH-2026-Q4-0917 with exact checksum:
 *         9f4c2e7b1d8a6035c4e91f02b7a8d3c6e51f4908a2b3c4d5e6f708192a3b4c5d
 */
export const EXPECTED_TALLEST_REGION = 'eu-west';
export const EXPECTED_CHECKSUM = '9f4c2e7b1d8a6035c4e91f02b7a8d3c6e51f4908a2b3c4d5e6f708192a3b4c5d';

function pdfEsc(s) {
    return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function buildAuditPdfBuffer() {
    // Page 1 content stream: heading + vector bar chart (numeric bar heights ONLY in vector rectangles, not in text!)
    const p1 = [
        'BT /F1 16 Tf 50 750 Td (Quarterly Regional Queue Latency Chart) Tj ET',
        'BT /F1 10 Tf 50 728 Td (Figure 1 below plots measured p99 queue wait across three active regions.) Tj ET',
        'BT /F1 10 Tf 50 712 Td (Bar heights are drawn to linear vertical scale from baseline y=420.) Tj ET',
        // Axis line
        '0.2 0.2 0.2 RG 1.5 w 80 420 m 480 420 l S',
        '80 420 m 80 650 l S',
        // Grid lines (no text numbers on individual bars; y-axis ticks at +50, +100, +150, +200)
        '0.82 0.82 0.82 RG 0.6 w',
        '80 470 m 480 470 l S',
        '80 520 m 480 520 l S',
        '80 570 m 480 570 l S',
        '80 620 m 480 620 l S',
        'BT /F2 8 Tf 42 418 Td (0 ms) Tj ET',
        'BT /F2 8 Tf 34 518 Td (100 ms) Tj ET',
        'BT /F2 8 Tf 34 618 Td (200 ms) Tj ET',
        // Bar 1: us-east (height 40 -> 40 ms)
        '0.18 0.48 0.78 rg 120 420 70 40 re f',
        'BT /F2 10 Tf 133 402 Td (us-east) Tj ET',
        // Bar 2: eu-west (height 190 -> 190 ms, clearly tallest!)
        '0.72 0.16 0.48 rg 245 420 70 190 re f',
        'BT /F2 10 Tf 257 402 Td (eu-west) Tj ET',
        // Bar 3: ap-south (height 90 -> 90 ms)
        '0.22 0.62 0.42 rg 370 420 70 90 re f',
        'BT /F2 10 Tf 380 402 Td (ap-south) Tj ET',
    ].join('\n');

    // Page 2 content stream: 38 dense 4.5pt monospace rows with hex SHA-256 digests
    const rows = [];
    rows.push('BT /F1 13 Tf 50 760 Td (Appendix B: Settlement Ledger SHA-256 Manifest) Tj ET');
    for (let i = 1; i <= 36; i++) {
        const y = 740 - i * 18;
        const batchId = `BATCH-2026-Q4-${String(900 + i).padStart(4, '0')}`;
        const hash =
            i === 17
                ? EXPECTED_CHECKSUM
                : `${String(i).padStart(2, '0')}a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff`;
        const line = `${batchId} | records=${1200 + i * 13} | sha256=${hash}`;
        rows.push(`BT /F2 4.5 Tf 50 ${y} Td (${pdfEsc(line)}) Tj ET`);
    }
    const p2 = rows.join('\n');

    const objects = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 7 0 R >>\nendobj\n',
        '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 8 0 R >>\nendobj\n',
        '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
        '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
        `7 0 obj\n<< /Length ${Buffer.byteLength(p1, 'utf8')} >>\nstream\n${p1}\nendstream\nendobj\n`,
        `8 0 obj\n<< /Length ${Buffer.byteLength(p2, 'utf8')} >>\nstream\n${p2}\nendstream\nendobj\n`,
    ];

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(pdf, 'utf8'));
        pdf += obj;
    }
    const xrefStart = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += '0000000000 65535 f \n';
    for (let i = 1; i < offsets.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    return Buffer.from(pdf, 'utf8');
}
