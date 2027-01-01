export interface LocalDictationEvents {
  /** 실제로 소리가 들어오기 시작했을 때 한 번. */
  onStart(): void;
  /** 받아쓴 글 전체로 한 번. 두 번째 값은 늘 빈 문자열이다. */
  onText(finalText: string, interimText: string): void;
  /** 끝났을 때 한 번. 정상이면 빈 문자열, 실패면 한국어 안내. startLocalDictation이 반환한 뒤에만 부른다. */
  onEnd(errorMessage: string): void;
  /** 녹음을 마치고 마이크를 놓은 뒤 받아쓰기를 기다리기 시작할 때. 120초가 되어 저절로 마칠 때도 부른다. */
  onProcessing?(): void;
}
export interface LocalDictation {
  /** 녹음을 마치고 받아쓴다. 녹음이 시작되기 전이면 그대로 끝낸다. */
  stop(): void;
  /** 녹음과 요청을 바로 버린다. 이후 아무 콜백도 부르지 않는다. */
  abort(): void;
}
export function localDictationIssue(): Promise<string>;
export function startLocalDictation(events: LocalDictationEvents): LocalDictation;
