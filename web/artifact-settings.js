import { api, Bar, Field, html, toast, useData, useState } from '/lib.js';
import { artifactSize } from '/artifacts.js';

const GB = 1e9, MB = 1e6;
/** 허브의 운영체제가 무엇이든 경로의 모양만 본다. 쓸 수 있는 폴더인지는 허브가 확인한다. */
const absolute = (path) => /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path);

export function ArtifactSettings({ state }) {
  const { data, error, reload } = useData('/artifacts/settings'), [edits, setEdits] = useState({}), [busy, setBusy] = useState(false), [failure, setFailure] = useState('');
  if (!data) return html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? '불러오는 중'}</p>`;
  // 바꾸지 않은 값은 받은 그대로 돌려보내 단위 변환으로 달라지지 않게 한다.
  const form = { root: data.root, max: String(data.maxBytes / GB), file: String(data.fileMaxBytes / MB), days: String(data.days), ...edits };
  const next = {
    root: 'root' in edits ? form.root.trim() : data.root, days: 'days' in edits ? Number(form.days) : data.days,
    maxBytes: 'max' in edits ? Math.round(Number(form.max) * GB) : data.maxBytes, fileMaxBytes: 'file' in edits ? Math.round(Number(form.file) * MB) : data.fileMaxBytes,
  };
  const dirty = Object.keys(next).some((k) => next[k] !== data[k]);
  const bind = (k) => ({ value: form[k], disabled: busy, onInput: (e) => { setFailure(''); setEdits((prev) => ({ ...prev, [k]: e.target.value })); } });
  const wrong = next.root && !absolute(next.root) ? '저장 위치는 절대 경로로 적으세요. 예: /Volumes/드라이브/zeta 또는 D:\\zeta'
    : next.fileMaxBytes > next.maxBytes ? '파일당 한도는 전체 한도보다 클 수 없습니다.' : '';
  const over = data.usedBytes > next.maxBytes, percent = data.maxBytes ? data.usedBytes / data.maxBytes * 100 : 0;
  const save = async (e) => {
    e.preventDefault();
    if (!dirty || wrong || busy) return;
    setBusy(true); setFailure('');
    try { await api('PUT', '/artifacts/settings', next); await reload(); setEdits({}); toast('시안 저장소 설정을 저장했습니다'); }
    catch (err) { setFailure(err.message); }
    finally { setBusy(false); }
  };
  const host = state.devices.find((d) => d.self)?.name;
  return html`<form class="stack artifact-settings" onSubmit=${save}>
    <p class="dim">작업자와 총괄이 만든 시안과 대화에 첨부한 파일을 이 허브${host ? `(${host})` : ''}에 모아 둡니다. 대화의 + 단추로 바로 보낸 미디어에는 적용하지 않습니다.</p>
    <div><div class="row"><span>사용량</span><b>${artifactSize(data.usedBytes)} / ${artifactSize(data.maxBytes)}</b></div><${Bar} value=${percent} tone=${percent >= 90 ? 'bad' : percent >= 75 ? 'warn' : ''} /></div>
    <${Field} label="저장 위치" hint="허브 컴퓨터에 이미 있는 폴더를 절대 경로로 적습니다. 별도 드라이브도 됩니다. 비우면 데이터 폴더에 둡니다. 위치를 바꾸면 새 시안부터 그곳에 두고, 먼저 만든 시안은 제자리에 남습니다."><input autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" placeholder="기본 위치 (데이터 폴더)" ...${bind('root')} /><//>
    <div class="two"><${Field} label="전체 한도 (GB)" hint="1GB는 10억 바이트입니다."><input type="number" required min="0.001" step="any" inputmode="decimal" ...${bind('max')} /><//>
      <${Field} label="파일당 한도 (MB)" hint="1MB는 100만 바이트입니다."><input type="number" required min="0.001" step="any" inputmode="decimal" ...${bind('file')} /><//></div>
    <${Field} label="보존일 (일)"><input type="number" required min="1" max="36500" step="1" inputmode="numeric" ...${bind('days')} /><//>
    <div class="artifact-policy"><b>자동 정리</b><ul>
      <li>만든 지 보존일이 지나면 지웁니다. 전체 한도를 넘으면 기간이 남았어도 오래된 시안부터 지웁니다.</li>
      <li>고정 보관한 시안은 기간이 지나거나 한도를 넘어도 지우지 않습니다. 고정을 풀면 그때부터 보존일을 다시 셉니다.</li>
      <li>고정한 시안도 전체 한도에 들어갑니다. 고정한 시안만으로 한도가 차면 새 시안을 저장하지 못합니다.</li>
      <li>지운 시안은 되살릴 수 없습니다. 대화에는 그림 대신 정리했다는 안내가 남습니다.</li></ul></div>
    ${wrong ? html`<p class="bad-text" role="alert">${wrong}</p>` : dirty && (over || next.days < data.days) && html`<p class="outside">${over ? '지금 사용량이 새 전체 한도보다 많습니다. ' : ''}저장하면 고정하지 않은 시안이 곧바로 정리될 수 있습니다. 남길 시안은 먼저 프로젝트의 시안 탭에서 고정하세요.</p>`}
    ${failure && html`<p class="bad-text" role="alert">${failure}</p>`}
    ${dirty && html`<div class="buttons"><button class="primary" disabled=${busy || !!wrong}>저장</button><button type="button" class="quiet" disabled=${busy} onClick=${() => { setEdits({}); setFailure(''); }}>되돌리기</button></div>`}
  </form>`;
}
