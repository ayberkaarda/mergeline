import { Link } from '../components/Link';
import { routePath } from '../router';
import { useTimelineHistory } from '../timeline/store';
import { TimelineView } from '../timeline/TimelineView';
import { Icon } from '../ui';

/**
 * The timeline: a recorded lab run replayed step by step, with one lane per client. Recordings
 * come from the lab ("Open in timeline") and last for the browser tab.
 */
export function TimelinePage() {
  const history = useTimelineHistory();
  if (!history) {
    return (
      <div className="sc-body app-body">
        <main className="sc-main">
          <section className="notice notice--empty" aria-labelledby="tl-empty">
            <span className="notice__icon">
              <Icon name="timeline" />
            </span>
            <h1 className="notice__title" id="tl-empty">
              Nothing recorded yet
            </h1>
            <p className="notice__text">
              The timeline replays a lab run edit by edit. Play a scenario in the lab, or edit the
              clients by hand, then choose Open in timeline.
            </p>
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
  // A new recording starts the view over: playhead at the end, fresh replay cache.
  return <TimelineView key={`${history.startedAt}-${history.updates.length}`} history={history} />;
}
