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
/** 기기 안 음성 인식 기능이 있는지 바로 본다. 있으면 빈 문자열, 없으면 한국어 안내. */
export function dictationIssue(): string;
export interface DictationStatus {
  /** 쓸 수 있으면 빈 문자열, 아니거나 알 수 없으면 한국어 안내. */
  issue: string;
  /** 설치 단추를 보여도 되는지. 단추를 누르면 installBrowserDictation을 부른다. */
  canInstall: boolean;
  /** 브라우저가 모델을 내려받는 중인지. 끝났는지는 상태를 다시 물어 확인한다. */
  downloading: boolean;
}
/** 한국어 모델의 상태를 묻기만 한다. 설치하지 않으며 거부하지 않는다. */
export function browserDictationStatus(): Promise<DictationStatus>;
/** browserDictationStatus의 issue만 준다. */
export function browserDictationIssue(): Promise<string>;
/** 설치 단추의 클릭 처리에서 앞에 await 없이 부른다. 내려받기가 끝날 때까지 오래 걸릴 수 있고, 설치 뒤의 상태를 준다. 거부하지 않는다. */
export function installBrowserDictation(): Promise<DictationStatus>;
/** 기기 안에서만 인식한다. 그렇게 할 수 없으면 시작하지 않고 onEnd로 알린다. */
export function startDictation(events: DictationEvents): Dictation;
