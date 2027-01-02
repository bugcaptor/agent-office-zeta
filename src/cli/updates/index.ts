import type { CliId } from '../types.ts';
import { createUpdater, type UpdateInfo } from './engine.ts';
import { thisSystem } from './system.ts';

export type { UpdateInfo } from './engine.ts';
const updater = createUpdater(thisSystem());

/** 설치된 버전과 그 설치 방식·채널의 최신 안정판을 견준다. 설치하거나 모델을 부르지 않는다. */
export async function inspectUpdate(cli: CliId): Promise<UpdateInfo> { return updater.inspectUpdate(cli); }

/**
 * inspectUpdate가 available로 돌려준 것만 업데이트하고, 다시 조회한 결과를 돌려준다.
 * 그 사이 설치 방식, 버전, 목표가 바뀌었으면 409, 업데이트가 실패했으면 502 HttpError를 던진다.
 * 이 CLI로 도는 실행이 있는지는 부르는 쪽이 먼저 확인한다.
 */
export async function applyUpdate(cli: CliId, expected: UpdateInfo): Promise<UpdateInfo> { return updater.applyUpdate(cli, expected); }
