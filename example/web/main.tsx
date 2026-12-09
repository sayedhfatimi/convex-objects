import { ConvexHttpClient } from "convex/browser";
import {
  Authenticated,
  AuthLoading,
  ConvexProviderWithAuth,
  ConvexReactClient,
  Unauthenticated,
  useAction,
  useMutation,
  usePaginatedQuery,
  useQuery,
} from "convex/react";
import {
  Component,
  type ReactNode,
  StrictMode,
  useCallback,
  useMemo,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import type { ObjectInfo } from "../../src/client/index.js";
import { useTimeBucket, useUpload } from "../../src/react/index.js";
import { api } from "../convex/_generated/api";

const url = import.meta.env.VITE_CONVEX_URL as string;
const convex = new ConvexReactClient(url);
const signInClient = new ConvexHttpClient(url);
const TOKEN = "convex-objects-example:token";

/**
 * The example's anonymous sign-in (`example/convex/auth.ts`): the token is
 * kept in localStorage, and renewed for the same subject when Convex asks
 * for a fresh one, so the page keeps its objects across reloads.
 */
async function fetchToken({
  forceRefreshToken,
}: {
  forceRefreshToken: boolean;
}): Promise<string | null> {
  const saved = localStorage.getItem(TOKEN);
  if (saved !== null && !forceRefreshToken) return saved;
  try {
    const token = await signInClient.action(
      api.auth.signIn,
      saved === null ? {} : { previous: saved },
    );
    localStorage.setItem(TOKEN, token);
    return token;
  } catch {
    return null;
  }
}

/**
 * `isAuthenticated` is always true because the page can always sign in:
 * `fetchToken` mints an anonymous token on demand, so there is no signed-out
 * state to report. Convex still checks the token; if `fetchToken` returns
 * `null` (sign-in failed) the provider shows `<Unauthenticated>`.
 */
function useAnonymousAuth() {
  const fetchAccessToken = useCallback(fetchToken, []);
  return useMemo(
    () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken }),
    [fetchAccessToken],
  );
}

/** The signed-in subject, read from the saved token. */
function subject(): string {
  const payload = localStorage.getItem(TOKEN)?.split(".")[1] ?? "";
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    return (JSON.parse(json) as { sub: string }).sub;
  } catch {
    return "?";
  }
}

function App() {
  const stores = useQuery(api.uploads.stores) ?? [];
  // Ticks every five minutes: passed as `at`, it re-runs each link query so a
  // page left open never holds an expired link.
  const at = useTimeBucket();
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", margin: "2rem" }}>
      <h1>convex-objects example</h1>
      <p>
        Signed in anonymously as <code>{subject()}</code>. Links are signed for
        the time bucket from {new Date(at).toLocaleTimeString()}.
      </p>
      <Upload stores={stores} />
      <ObjectList stores={stores} at={at} />
    </main>
  );
}

function Upload({ stores }: { stores: string[] }) {
  const [chosen, setChosen] = useState<string | undefined>();
  // `local` when the deployment declares it, else the first store.
  const store =
    chosen ?? (stores.includes("local") ? "local" : (stores[0] ?? "convex"));
  const startUpload = useAction(api.uploads.startUpload);
  const finishUpload = useMutation(api.uploads.finishUpload);
  const { upload, progress, state, error, abort } = useUpload({
    create: (file) =>
      startUpload({
        store,
        contentType: file.type || "application/octet-stream",
        size: file.size,
        filename: file.name,
      }),
    complete: (args) => finishUpload(args),
  });
  const busy = state === "uploading" || state === "completing";
  return (
    <section>
      <h2>Upload</h2>
      <p>
        <small>
          On an S3 store a file from 16 MiB goes multipart, in 8 MiB parts.
        </small>
      </p>
      <label>
        Store{" "}
        <select value={store} onChange={(e) => setChosen(e.target.value)}>
          {stores.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>{" "}
      <input
        type="file"
        disabled={busy}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          // The hook keeps the error in `error`; nothing else to do here.
          if (file) upload(file).catch(() => {});
        }}
      />
      {busy && (
        <button type="button" onClick={abort}>
          Cancel
        </button>
      )}
      <p>
        {state} {Math.round(progress)}%{error && ` (${error.message})`}
      </p>
    </section>
  );
}

function ObjectList({ stores, at }: { stores: string[]; at: number }) {
  // A download link named after the file needs `responseOverrides`: the
  // page asks for one only where the store has it.
  const fileNameStores = useQuery(api.uploads.fileNameStores) ?? [];
  const { results, status, loadMore } = usePaginatedQuery(
    api.uploads.listMine,
    {},
    { initialNumItems: 25 },
  );
  // A tombstone (deleted, or a moved object's old place) is not shown.
  const live = results.filter((o) => o.status !== "deleted");
  return (
    <section>
      <h2>Your objects</h2>
      <table cellPadding={4}>
        <thead>
          <tr>
            <th>id</th>
            <th>store</th>
            <th>status</th>
            <th>bytes</th>
            <th>file</th>
            <th>links</th>
            <th>move</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {live.map((o) => (
            <ObjectRow
              key={o.id}
              o={o}
              stores={stores}
              namesFiles={fileNameStores.includes(o.store)}
              at={at}
            />
          ))}
        </tbody>
      </table>
      {status === "CanLoadMore" && (
        <button type="button" onClick={() => loadMore(25)}>
          More
        </button>
      )}
    </section>
  );
}

function ObjectRow({
  o,
  stores,
  namesFiles,
  at,
}: {
  o: ObjectInfo;
  stores: string[];
  namesFiles: boolean;
  at: number;
}) {
  const remove = useMutation(api.uploads.remove);
  const moveTo = useMutation(api.uploads.moveTo);
  const others = stores.filter((s) => s !== o.store);
  const [target, setTarget] = useState<string | undefined>();
  const [movedFrom, setMovedFrom] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const destination =
    target !== undefined && others.includes(target) ? target : others[0];
  const filename =
    typeof o.metadata?.filename === "string" ? o.metadata.filename : undefined;
  const fail = (e: unknown) => setProblem((e as Error).message);
  return (
    <tr>
      <td>
        <code>{o.id}</code>
      </td>
      <td>
        {o.store}
        {movedFrom !== undefined &&
          (movedFrom === o.store
            ? " (moving…)"
            : ` (moved from ${movedFrom}, same id)`)}
      </td>
      <td>
        {o.status}
        {o.failure && `: ${o.failure}`}
      </td>
      <td>{o.size}</td>
      <td>{filename}</td>
      <td>
        {o.status === "ready" && (
          <Guard key={o.store}>
            <DownloadLink id={o.id} at={at} label="open" />{" "}
            {filename && namesFiles && (
              <Guard key={o.store}>
                <DownloadLink
                  id={o.id}
                  at={at}
                  filename={filename}
                  label="download"
                />
              </Guard>
            )}
          </Guard>
        )}
      </td>
      <td>
        {o.status === "ready" && destination !== undefined && (
          <>
            <select
              value={destination}
              onChange={(e) => setTarget(e.target.value)}
            >
              {others.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>{" "}
            <button
              type="button"
              onClick={() => {
                setProblem(undefined);
                setMovedFrom(o.store);
                moveTo({ id: o.id, store: destination }).catch(fail);
              }}
            >
              Move
            </button>
          </>
        )}
      </td>
      <td>
        <button type="button" onClick={() => remove({ id: o.id }).catch(fail)}>
          Delete
        </button>
        {problem && <small> {problem}</small>}
      </td>
    </tr>
  );
}

/**
 * A link signed for the bucket `at`; a new bucket re-runs the query and
 * signs a fresh link. With `filename` it needs `responseOverrides`.
 */
function DownloadLink({
  id,
  at,
  filename,
  label,
}: {
  id: string;
  at: number;
  filename?: string;
  label: string;
}) {
  const href = useQuery(api.uploads.downloadUrl, {
    id,
    at,
    ...(filename === undefined ? {} : { filename }),
  });
  return href ? (
    <a href={href} target="_blank" rel="noreferrer">
      {label}
    </a>
  ) : null;
}

/** Shows a link the store refuses to sign (`CAPABILITY`) as a note, not a crash. */
class Guard extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? (
      <small title={this.state.error.message}>(not on this store)</small>
    ) : (
      this.props.children
    );
  }
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ConvexProviderWithAuth client={convex} useAuth={useAnonymousAuth}>
      <AuthLoading>Signing in…</AuthLoading>
      <Unauthenticated>
        Sign-in failed: set EXAMPLE_AUTH_KEY on the deployment
        (scripts/probes-up.sh prints one).
      </Unauthenticated>
      <Authenticated>
        <App />
      </Authenticated>
    </ConvexProviderWithAuth>
  </StrictMode>,
);
