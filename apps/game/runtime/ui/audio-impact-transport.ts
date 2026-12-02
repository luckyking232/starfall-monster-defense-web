import evidence from '../audio-cues.json';
import type { UiAudioImpactRepeatsMessage, UiEvent, UiEventMessage, UiHostMessage } from './protocol';

type FramedImpact = UiEventMessage & { event: Extract<UiEvent, {name:'audio-play'}> & {frame:number} };
type Cue = { samples?: readonly unknown[]; loop?: readonly number[]; stop?: string };
const singleSampleImpacts = new Set(Object.entries(evidence.effects as Record<string,Cue>)
  .filter(([path,cue]) => path.endsWith('_hit') && cue.samples?.length === 1 && !cue.loop && !cue.stop)
  .map(([path]) => path));

function isFramedImpact(message: UiHostMessage): message is FramedImpact {
  if (message.type !== 'event' || message.event.name !== 'audio-play' || message.event.kind !== 'sfx') return false;
  const { frame,path } = message.event;
  return frame !== undefined && Number.isSafeInteger(frame) && frame >= 0 && singleSampleImpacts.has(path);
}

/** Transport only: the leading impact is always sent in its original envelope. */
export class AudioImpactTransport {
  private first: FramedImpact | undefined;
  private readonly repeats: FramedImpact[] = [];

  constructor(private readonly post: (message: UiHostMessage, transfer?: Transferable[]) => void) {}

  send(message: UiHostMessage, transfer?: Transferable[]): void {
    const first = this.first;
    if (!transfer?.length && isFramedImpact(message)) {
      if (first && message.session === first.session && message.battleEpoch === first.battleEpoch &&
          message.event.path === first.event.path && Object.is(message.event.frame,first.event.frame)) {
        this.repeats.push(message);
        return;
      }
      this.flush();
      this.first = message;
    } else {
      this.flush();
    }
    this.post(message,transfer);
  }

  flush(): void {
    const first = this.first;
    this.first = undefined;
    if (!first || !this.repeats.length) return;
    let output: UiEventMessage | UiAudioImpactRepeatsMessage;
    if (this.repeats.length === 1) output = this.repeats[0]!;
    else {
      const { protocol,session,battleEpoch,event: { path,frame } } = first;
      const hits: UiAudioImpactRepeatsMessage['hits'] = this.repeats.map(({event:{id,emitter}}) =>
        emitter === undefined ? [id] : [id,emitter]);
      output = { protocol,session,type:'audio-impact-repeats',path,frame,hits,
        ...(battleEpoch !== undefined && {battleEpoch}) };
    }
    this.repeats.length = 0;
    this.post(output);
  }
}
