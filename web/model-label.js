import { encodedEffort, namedEffort } from '/backends.js';
import { LABEL } from '/lib.js';

export const backendName = (backend) => LABEL[backend] ?? backend;
export const defaultModelName = (backend) => backend === 'openrouter' ? '모델 미지정' : 'CLI 기본 모델';
export const shortModel = (id) => id.split('/').at(-1) || id;
export { namedEffort };
export const separateEffort = (backend, model, effort) => effort === encodedEffort(backend, model) ? null : effort;

/** 대화 모델의 별칭 표기 관례. 실제 작업 이력에는 확인된 매핑(encodedEffort)만 쓴다. */
export function chatModelEffort(backend, model) {
  if (backend === 'agy') return encodedEffort(backend, model);
  const suffix = model && /(?:[:\s-]([a-z]+)|\(([a-z]+)\)|\[([a-z]+)\])$/i.exec(shortModel(model));
  return suffix ? namedEffort(backend, (suffix[1] ?? suffix[2] ?? suffix[3]).toLowerCase()) : null;
}
