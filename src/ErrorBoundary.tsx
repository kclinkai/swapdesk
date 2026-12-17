import { Component, type ReactNode } from 'react';
import { Button } from './Button';
import { Icon } from './icons';
import { t } from './i18n';

type Props = {
  children: ReactNode;
  resetKey?: string | number | null;
  inline?: boolean;
  onReset?: () => void;
};

type State = {
  hasError: boolean;
};

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    console.error('SwapDesk UI error:', error.name || 'Error');
  }

  componentDidUpdate(previous: Props) {
    if (this.state.hasError && previous.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  private readonly reset = () => {
    this.setState({ hasError: false });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    if (this.props.inline) {
      return (
        <div className="panel quiet-empty" role="alert">
          <Icon name="alert"/>
          <p>{t("화면을 표시하는 중 문제가 발생했습니다.")}</p>
          <p>{t("계정과 저장 파일은 보존됩니다.")}</p>
          <div className="row-controls">
            <Button type="button" small onClick={() => window.location.reload()}>{t("화면 다시 불러오기")}</Button>
            <Button type="button" small primary onClick={this.reset}>{t("다시 시도")}</Button>
          </div>
        </div>
      );
    }
    return (
      <div className="desktop-required" role="alert">
        <Icon name="alert"/>
        <h1>SwapDesk</h1>
        <p>{t("화면을 표시하는 중 문제가 발생했습니다.")}</p>
        <p>{t("계정과 저장 파일은 보존됩니다.")}</p>
        <div className="row-controls">
          <Button type="button" onClick={() => window.location.reload()}>{t("화면 다시 불러오기")}</Button>
          <Button type="button" primary onClick={this.reset}>{t("다시 시도")}</Button>
        </div>
      </div>
    );
  }
}
