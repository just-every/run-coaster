import { PDFDocument, StandardFonts } from 'pdf-lib'

export async function hotelFolio({ ambiguous = false } = {}) {
  const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const [pageIndex, rows] of [
    [
      ['Blake Street Hotel'],
      ['Guest Folio'],
      ['Currency: USD'],
      ['Folio date: 2026-10-08'],
      ['2026-10-06 Room', '$179.00'],
      ['2026-10-06 Lodging tax', '$27.40'],
      ['Page total', '$206.40'],
      ...(ambiguous ? [['Folio total', '$206.40']] : []),
    ],
    [
      ['Blake Street Hotel'],
      ['Guest Folio'],
      ['2026-10-07 Room', '$179.00'],
      ['2026-10-07 Lodging tax', '$27.40'],
      ['Folio total', '$412.80'],
      ['Visa payment', '-$412.80'],
      ['Balance due', '$0.00'],
    ],
  ].entries()) {
    const page = pdf.addPage([612, 792])
    for (const [index, [label, amount]] of rows.entries()) {
      const y = 745 - index * 24
      page.drawText(label, { x: 60, y, font, size: 12 })
      if (amount) page.drawText(amount, { x: 445, y, font, size: 12 })
    }
    page.drawText('Page ' + (pageIndex + 1) + ' of 2', { x: 60, y: 45, font, size: 12 })
  }
  return Buffer.from(await pdf.save())
}
