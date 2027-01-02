/** 사람에게 보이는 작업 번호. 137 → #89. 화면과 허브가 함께 쓴다. 주소, API, DB, 명령의 번호는 그대로 10진수다. */
export const taskNumber = (id) => (Number.isSafeInteger(Number(id)) && Number(id) > 0 ? `#${Number(id).toString(16).toUpperCase()}` : '');
/** 에이전트에게는 명령에 쓸 번호와 사람이 보는 번호를 함께 준다. */
export const taskRef = (id) => `task ${id} (${taskNumber(id)})`;

const REF = String.raw`\btask (\d+)(?: \(#[\dA-F]+\))?`;
const refs = (text) => text.replace(new RegExp(REF, 'g'), (_, id) => taskNumber(id));

/** 기록에 남은 명령 한 줄. 작업을 가리키는 번호만 바꾸고 이름이나 메시지 번호는 둔다. */
export const actionText = (line) => line
  .replace(/^(task\.(?:send|done|stop|read) )(\d+)$/, (_, head, id) => head + taskNumber(id))
  .replace(/^(aoz\s+(?:aoz\s+)?task\s+(?:show|send|done|stop|hold|resume|move|run|models|configure|integrate|face) )(\d+)$/, (_, head, id) => head + taskNumber(id))
  .replace(/^(aoz\s+(?:aoz\s+)?message\s+send )(?:task|작업)\s*#?(\d+)$/i, (_, head, id) => head + taskNumber(id))
  .replace(/^(task\.start .*\()task (\d+)\)$/s, (_, head, id) => `${head}${taskNumber(id)})`);

/** 허브가 에이전트에게 쓴 글을 사람에게 보일 때. 허브가 쓰는 꼴만 바꾸고, 사람과 AI가 쓴 글의 숫자는 짐작해 바꾸지 않는다. */
export const hostText = (text) => text
  .replace(new RegExp(`^(message from )?${REF}(?= ")`), (_, head = '', id) => head + taskNumber(id))
  .replace(/^(message from .*\(answer with message send to ")task (\d+)"\)$/m, (_, head, id) => `${head}${taskNumber(id)}")`)
  .replace(new RegExp(`^- ${REF}(?= ".*": )`, 'gm'), (_, id) => `- ${taskNumber(id)}`)
  .replace(/^(- #[\dA-F]+ ".*": )(it depends on task .*)$/gm, (_, head, why) => head + refs(why))
  .replace(/^(\(host: message sent to )([^\n]*)$/gm, (_, head, to) => head + to.replace(/(^|, )task (\d+)(?=, |\)|\. )/g, (_all, sep, id) => sep + taskNumber(id)))
  .replace(/(\n… \[cut; )task\.read (\d+)( for the full report\])$/, (_, head, id, tail) => head + taskNumber(id) + tail)
  .replace(/^(?:task\.(?:send|done|stop|read)|aoz) .*?(?= →$| failed: )/gm, actionText);
