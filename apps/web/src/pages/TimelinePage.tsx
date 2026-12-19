import { type ReactNode, useEffect, useMemo } from 'react';
import { Link } from '../components/Link';
import { routePath } from '../router';
import { buildTimeline } from '../timeline/derive';
import { Replayer } from '../timeline/replay';
import { type TimelineRecording, useTimelineRecording } from '../timeline/store';
import { TimelineView } from '../timeline/TimelineView';
import { Icon } from '../ui';

/**
 * The timeline: a recorded lab run replayed step by step, with one lane per client. Recordings
 * come from the lab ("Open in timeline") and last for the browser tab.
 */
export function TimelinePage() {
  const recording = useTimelineRecording();
  if (!recording) {
    return (
      <Notice id="tl-empty" title="Nothing recorded yet">
        The timeline replays a lab run edit by edit. Play a scenario in the lab, or edit the clients
        by hand, then choose Open in timeline.
      </Notice>
    );
  }
  // A new recording starts the view over: playhead at the end, fresh replay cache.
  const { history } = recording;
  return <Replay key={`${history.startedAt}-${history.updates.length}`} recording={recording} />;
}

function Replay({ recording }: { readonly recording: TimelineRecording }) {
  const { history, persisted } = recording;
  const prepared = useMemo(() => {
    try {
      const timeline = buildTimeline(history);
      return { timeline, replayer: new Replayer(timeline), error: undefined };
    } catch (error) {
      return { timeline: undefined, replayer: undefined, error: String(error) };
    }
  }, [history]);
  useEffect(() => () => prepared.replayer?.destroy(), [prepared]);
  if (!prepared.timeline || !prepared.replayer) {
    return (
      <Notice id="tl-broken" title="This recording cannot be replayed">
        Its updates do not add up to a document ({prepared.error}). Record the run again in the lab.
      </Notice>
    );
  }
  return (
    <TimelineView timeline={prepared.timeline} replayer={prepared.replayer} persisted={persisted} />
  );
}

function Notice({
  id,
  title,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="sc-body app-body">
      <main className="sc-main">
        <section className="notice notice--empty" aria-labelledby={id}>
          <span className="notice__icon">
            <Icon name="timeline" />
          </span>
          <h1 className="notice__title" id={id}>
            {title}
          </h1>
          <p className="notice__text">{children}</p>
          <div className="notice__actions">
            <Link to={routePath({ name: 'lab' })} className="ml-btn ml-btn--primary">
              <Icon name="lab" />
              Open the lab
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}
