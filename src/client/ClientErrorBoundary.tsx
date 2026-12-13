import { Component, type ErrorInfo, type ReactNode } from "react";
import { logDiagnostic } from "../shared/diagnostics";
import { resolveAppLanguage, translate } from "../shared/i18n/catalog";

type Props = {
  /** Which client root this boundary protects, for example `goal_app`. */
  root: string;
  children: ReactNode;
};

type State = { failed: boolean };

/**
 * The subreddit's language is part of the state a crashed tree never
 * delivered, so the fallback uses the browser's language, falling back to the
 * default language.
 */
function browserLanguage(): ReturnType<typeof resolveAppLanguage> {
  const tag = globalThis.navigator?.language ?? "";
  const exact = resolveAppLanguage(tag);
  if (exact !== resolveAppLanguage(undefined) || !tag.includes("-")) {
    return exact;
  }
  return resolveAppLanguage(tag.split("-")[0]);
}

/**
 * Catches a render failure in a client root. Without it React unmounts the
 * whole tree and the viewer sees an empty post (R-W1-03). The fallback is the
 * already translated load-error message, and the failure is logged once as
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
        {translate(browserLanguage(), "post.loadError")}
      </div>
    );
  }
}
