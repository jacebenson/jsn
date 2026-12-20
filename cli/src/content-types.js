// Content types for the files people attach to records, as browsers send them. Anything else stays generic.

const TYPES = {
  bmp: 'image/bmp', css: 'text/css', csv: 'text/csv', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  eml: 'message/rfc822', gif: 'image/gif', gz: 'application/gzip', htm: 'text/html', html: 'text/html',
  ico: 'image/x-icon', ics: 'text/calendar', jpeg: 'image/jpeg', jpg: 'image/jpeg', js: 'text/javascript',
  json: 'application/json', log: 'text/plain', md: 'text/markdown', mov: 'video/quicktime', mp3: 'audio/mpeg',
  mp4: 'video/mp4', msg: 'application/vnd.ms-outlook', odp: 'application/vnd.oasis.opendocument.presentation',
  ods: 'application/vnd.oasis.opendocument.spreadsheet', odt: 'application/vnd.oasis.opendocument.text',
  pdf: 'application/pdf', png: 'image/png', ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', rtf: 'application/rtf',
  svg: 'image/svg+xml', tar: 'application/x-tar', tif: 'image/tiff', tiff: 'image/tiff', tsv: 'text/tab-separated-values',
  txt: 'text/plain', wav: 'audio/wav', webp: 'image/webp', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xml: 'text/xml',
  yaml: 'application/yaml', yml: 'application/yaml', zip: 'application/zip',
};

export function contentTypeOf(fileName) {
  const extension = /\.([a-z0-9]+)$/i.exec(fileName)?.[1].toLowerCase();
  return Object.hasOwn(TYPES, extension ?? '') ? TYPES[extension] : 'application/octet-stream';
}
