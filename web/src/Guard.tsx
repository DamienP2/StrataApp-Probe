// Une vue qui ne peut pas s'afficher ne laisse jamais la page vide : l'erreur est dite, et la vue
// est réessayée d'elle-même (la mesure fautive a pu passer).
import { Component, type ReactNode } from 'react';
import { Empty, t } from '@strata/ui';
import { TriangleAlert } from 'lucide-react';

const RETRY = 5000;

export class Guard extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  private timer = 0;

  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }

  componentDidCatch() {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.setState({ error: null }), RETRY);
  }

  componentWillUnmount() {
    clearTimeout(this.timer);
  }

  render() {
    if (this.state.error === null) return this.props.children;
    return (
      <div role="alert" title={this.state.error}>
        <Empty icon={TriangleAlert} text={t('This view cannot be shown')} />
      </div>
    );
  }
}
