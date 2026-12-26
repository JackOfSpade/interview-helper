// The career drop accepts any file type: everything but plain text is converted first.
// An interview and General Q&A share these rules and messages.
const baseName = path => String(path || '').split(/[\\/]/u).pop();
// .txt and .md are passed to the compile untouched (same path, same bytes).
const isPassThroughCareerName = path => /\.(txt|md)$/iu.test(baseName(path));

const text = (value, limit) => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : '';

export const UNSAFE_CAREER_NAME = 'Each career file needs a safe visible filename. Rename files containing control or invisible formatting characters and try again.';
export const needsCareerConversion = paths => typeof window.interviewAppAPI?.convertCareerFiles === 'function' && !paths.every(isPassThroughCareerName);

/**
 * Converts the dropped files to text. Returns the rows to list (null when the conversion failed as a whole), the paths
 * and names that converted, the reason nothing can be imported, and a warning about files that were left out.
 */
export async function convertCareerDrop(nodeId, paths) {
  let reply = null;
  try { reply = await window.interviewAppAPI.convertCareerFiles({ nodeId, filePaths: paths }); } catch { /* reported as a failed conversion */ }
  const plan = planCareerConversionResults(paths, reply);
  const nothing = { rows: null, good: [], names: [], error: null, warning: null };
  if (!plan) return { ...nothing, error: 'The files could not be converted to text. Try again.' };
  if (!plan.good.length) return { ...nothing, rows: plan.rows, error: 'None of the dropped files could be converted to text, so nothing was imported.' };
  const warning = plan.refused ? `${plan.refused} of ${paths.length} files could not be converted and were left out. Continuing with the ${plan.good.length} that were.` : null;
  return { rows: plan.rows, good: plan.good.map(item => item.filePath), names: plan.rows.filter(row => row.ok).map(row => row.name), error: null, warning };
}

/**
 * Pairs the dropped paths with the conversion reply (same order). Main answers
 * { files:[{ name, convertedName, filePath, status, method, reason, machineExtracted, token }] }
 * with status 'converted' | 'passthrough' | 'refused'. Returns { rows, good: [{ filePath }], refused }
 * or null when the reply is unusable.
 */
function planCareerConversionResults(dropped, reply) {
  const files = reply?.files;
  if (!reply?.success || !Array.isArray(files) || files.length !== dropped.length) return null;
  const rows = []; const good = [];
  files.forEach((file, index) => {
    const name = text(file?.name, 180) || baseName(dropped[index]);
    const filePath = text(file?.filePath, 4096);
    if ((file?.status === 'converted' || file?.status === 'passthrough') && filePath) {
      good.push({ filePath });
      rows.push({ name, ok: true, convertedName: text(file.convertedName, 200) || name, method: file.machineExtracted === true ? 'machine_extracted' : file.status === 'passthrough' ? 'passthrough' : text(file.method, 60),
        note: text(file.reason, 400), token: text(file.token, 200) });
    } else rows.push({ name, ok: false, reason: text(file?.reason, 300) || 'This file could not be converted to text.' });
  });
  return { rows, good, refused: rows.length - good.length };
}
