export interface DictationEvents {
  /** 브라우저가 듣기 시작했을 때 한 번. */
  onStart(): void;
  /** 이 세션에서 지금까지 확정한 글 전체와 아직 바뀔 수 있는 글. 덧붙이지 말고 통째로 바꿔 쓴다. */
  onText(finalText: string, interimText: string): void;
  /** 끝났을 때 한 번. 정상이면 빈 문자열, 실패면 한국어 안내. startDictation이 반환한 뒤에만 부른다. */
  onEnd(errorMessage: string): void;
}
export interface Dictation {
  /** 그만 듣고 마지막 결과까지 받은 뒤 onEnd를 부른다. */
  stop(): void;
  /** 바로 버린다. 이후 아무 콜백도 부르지 않는다. */
  abort(): void;
}
export function dictationIssue(): string;
export function startDictation(events: DictationEvents): Dictation;
