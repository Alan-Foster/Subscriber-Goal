import { Component, type ErrorInfo, type ReactNode } from "react";
import { logDiagnostic } from "../shared/diagnostics";
import { translate } from "../shared/i18n/catalog";

type Props = {
  /** Which client root this boundary protects, for example `goal_app`. */
  root: string;
  children: ReactNode;
};

type State = { failed: boolean };

/**
 * Catches a render failure in a client root. Without it React unmounts the
 * whole tree and the viewer sees an empty post (R-W1-03). The fallback is the
 * English load-error message: the subreddit's language is part of the state a
 * crashed tree never delivered. The failure is logged once as
 * `client_render_failed`, which the client reporter forwards to the server.
 */
export class ClientErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    logDiagnostic(
      "error",
      "client_render_failed",
      { workflow: this.props.root, phase: "render" },
      error,
    );
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        role="alert"
        className="flex h-full w-full items-center justify-center p-4 text-center text-sm"
      >
        {translate("en", "post.loadError")}
      </div>
    );
  }
}
