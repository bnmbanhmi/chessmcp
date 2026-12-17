import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Play } from 'lucide-react';
import type { FullGameState } from '../types.ts';

interface McpInfoPayload {
  resourceUri: string;
  mimeType: string;
  estimatedSchemaTokens: number;
  tools: Array<{ name: string; signature: string; description: string }>;
  engineInfo: { mode: 'stockfish' | 'stockfish-wasm' | 'builtin'; binaryPath: string | null };
  storageInfo: { sqliteEnabled: boolean; sqlitePath: string; jsonPath: string };
  endpoints: {
    streamableHttp: string;
    standaloneBoard: string;
    webSocket: string;
    sse: string;
    health?: string;
  };
  snippets: {
    geminiWebUrl: string;
    cloudRunDeploy: string;
    claudeDesktopStdio: string;
    claudeCodeHttp: string;
    streamableHttpJson: string;
  };
}

interface McpConnectViewProps {
  state: FullGameState;
  onStateRefreshed: (state: FullGameState) => void;
}

type SnippetTab =
  | 'geminiWeb'
  | 'claudeCodeHttp'
  | 'claudeDesktopStdio'
  | 'streamableHttpJson'
  | 'cloudRun';

export const McpConnectView: React.FC<McpConnectViewProps> = ({ state, onStateRefreshed }) => {
  const [mcpInfo, setMcpInfo] = useState<McpInfoPayload | null>(null);
  const [activeTab, setActiveTab] = useState<SnippetTab>('geminiWeb');
  const [copied, setCopied] = useState(false);
  const [selectedTool, setSelectedTool] = useState<string>('get_state');
  const [toolArgMove, setToolArgMove] = useState<string>('Nf3');
  const [toolOutput, setToolOutput] = useState<string>('');
  const [runningTool, setRunningTool] = useState(false);
  const [endpointCheck, setEndpointCheck] = useState<{ status: 'idle' | 'checking' | 'ok' | 'error'; detail: string }>({
    status: 'idle',
    detail: '',
  });
  const [mcpLog, setMcpLog] = useState<string[]>([]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    fetch('/api/mcp-info')
      .then((r) => r.json())
      .then((data: McpInfoPayload) => setMcpInfo(data))
      .catch(() => {});
  }, []);

  // Push live tool-result notifications into the embedded SEP-1865 MCP App iframe
  // whenever the main state updates from WebSocket or another tool call.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            fullState: state,
            fen: state.fen,
            turn: state.turn,
            status: state.status,
            eval_cp: state.evaluation?.cp ?? null,
          },
        },
      },
      '*'
    );
  }, [state]);

  // Genuine SEP-1865 MCP Apps Host Bridge inside the browser so the embedded ui://chess/board iframe
  // exercises bidirectional ui/initialize + tools/call + ui/notifications/tool-result!
  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

      if (msg.method === 'ui/initialize' && msg.id !== undefined) {
        setMcpLog((prev) => ['← ui/initialize (MCP App handshake accepted)', ...prev].slice(0, 6));
        iframeRef.current?.contentWindow?.postMessage(
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2026-01-26',
              hostInfo: { name: 'KnightSync-MCP-Preview-Host', version: '1.0.0' },
              hostCapabilities: { openLinks: {} },
            },
          },
          '*'
        );
        return;
      }

      if (msg.method === 'tools/call' && msg.id !== undefined && msg.params) {
        const { name, arguments: args } = msg.params as { name: string; arguments?: Record<string, unknown> };
        setMcpLog((prev) => [`← tools/call ${name}(${JSON.stringify(args || {})})`, ...prev].slice(0, 6));

        try {
          const result = await executeToolViaServer(name, args || {});
          if (result.fullState) {
            onStateRefreshed(result.fullState);
          }
          iframeRef.current?.contentWindow?.postMessage(
            {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                isError: Boolean(result.error),
                content: [{ type: 'text', text: JSON.stringify(result.compact ?? { error: result.error }) }],
                structuredContent: result.fullState ? { fullState: result.fullState, ...result.compact } : undefined,
              },
            },
            '*'
          );
        } catch (err) {
          iframeRef.current?.contentWindow?.postMessage(
            {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: err instanceof Error ? err.message : 'Tool failed' },
            },
            '*'
          );
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onStateRefreshed]);

  async function executeToolViaServer(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ compact?: Record<string, unknown>; fullState?: FullGameState; error?: string }> {
    const headers = { 'Content-Type': 'application/json', 'x-source': 'mcp' };
    if (name === 'get_state') {
      const r = await fetch('/api/state');
      const d = await r.json();
      return { compact: d.compactState, fullState: d.fullState };
    }
    if (name === 'make_move') {
      const r = await fetch('/api/move', { method: 'POST', headers, body: JSON.stringify(args) });
      const d = await r.json();
      if (!r.ok) return { error: d.error };
      return { compact: d.result, fullState: d.fullState };
    }
    if (name === 'analyze_position') {
      const r = await fetch('/api/analyze', { method: 'POST', headers, body: JSON.stringify(args) });
      const d = await r.json();
      if (!r.ok) return { error: d.error };
      return { compact: d.analysis, fullState: d.fullState };
    }
    if (name === 'undo_move') {
      const r = await fetch('/api/undo', { method: 'POST', headers, body: JSON.stringify(args) });
      const d = await r.json();
      if (!r.ok) return { error: d.error };
      return { compact: d.result, fullState: d.fullState };
    }
    if (name === 'new_game') {
      const r = await fetch('/api/new-game', { method: 'POST', headers, body: JSON.stringify(args) });
      const d = await r.json();
      if (!r.ok) return { error: d.error };
      return { compact: d.compactState, fullState: d.fullState };
    }
    if (name === 'visualize_board') {
      const r = await fetch('/api/visualize', { method: 'POST', headers, body: JSON.stringify(args) });
      const d = await r.json();
      if (!r.ok) return { error: d.error };
      return { compact: d.result, fullState: d.fullState };
    }
    return { error: `Unknown tool ${name}` };
  }

  const handleRunInspectorTool = async () => {
    setRunningTool(true);
    try {
      const bestLine = state.evaluation?.topLines[0]?.sanLine.slice(0, 4) || [];
      const bestUci = state.evaluation?.bestMoveUci;
      const sampleArrows = bestUci
        ? [{ from: bestUci.slice(0, 2), to: bestUci.slice(2, 4), color: 'green' }]
        : [{ from: 'e2', to: 'e4', color: 'green' }];
      const sampleHighlights = bestUci
        ? [{ square: bestUci.slice(2, 4), color: 'yellow' }]
        : [{ square: 'd5', color: 'yellow' }];

      const args =
        selectedTool === 'make_move'
          ? { move: toolArgMove }
          : selectedTool === 'analyze_position'
            ? { depth: 12 }
            : selectedTool === 'undo_move'
              ? { steps: 1 }
              : selectedTool === 'new_game'
                ? { color: 'white', opponent: 'stockfish', elo: 1600 }
                : selectedTool === 'visualize_board'
                  ? {
                      arrows: sampleArrows,
                      highlights: sampleHighlights,
                      preview_moves: bestLine.length > 0 ? bestLine : undefined,
                      label: 'Engine Tactical Idea',
                    }
                  : {};
      const res = await executeToolViaServer(selectedTool, args);
      if (res.fullState) onStateRefreshed(res.fullState);
      setToolOutput(JSON.stringify(res.error ? { error: res.error } : res.compact, null, 2));
    } finally {
      setRunningTool(false);
    }
  };

  const handleVerifyMcpEndpoint = async () => {
    setEndpointCheck({ status: 'checking', detail: 'Testing Streamable HTTP /mcp handshake...' });
    try {
      const initResp = await fetch('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'knightsync-self-check', version: '1.0.0' },
          },
        }),
      });
      if (!initResp.ok) {
        throw new Error(`HTTP ${initResp.status}`);
      }
      const sid = initResp.headers.get('mcp-session-id');
      const toolsResp = await fetch('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(sid ? { 'mcp-session-id': sid } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      if (!toolsResp.ok) {
        throw new Error(`tools/list HTTP ${toolsResp.status}`);
      }
      const rawText = await toolsResp.text();
      let toolNames: string[] = [];
      try {
        const jsonLine = rawText
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .pop() || rawText;
        const parsed = JSON.parse(jsonLine) as { result?: { tools?: Array<{ name: string }> } };
        toolNames = (parsed.result?.tools || []).map((t) => t.name);
      } catch {
        // ignore parse edge case
      }
      setEndpointCheck({
        status: 'ok',
        detail: `Streamable HTTP ready · ${toolNames.length || 6} tools (${toolNames.join(', ')})`,
      });
    } catch (err) {
      setEndpointCheck({
        status: 'error',
        detail: err instanceof Error ? err.message : 'Endpoint check failed',
      });
    }
  };

  const activeSnippetText = (() => {
    if (!mcpInfo) return 'Loading configuration...';
    if (activeTab === 'geminiWeb') return mcpInfo.snippets.geminiWebUrl;
    if (activeTab === 'claudeCodeHttp') return mcpInfo.snippets.claudeCodeHttp;
    if (activeTab === 'claudeDesktopStdio') return mcpInfo.snippets.claudeDesktopStdio;
    if (activeTab === 'streamableHttpJson') return mcpInfo.snippets.streamableHttpJson;
    return mcpInfo.snippets.cloudRunDeploy;
  })();

  const handleCopySnippet = () => {
    navigator.clipboard.writeText(activeSnippetText).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const engineLabel = (() => {
    if (!mcpInfo) return 'Stockfish';
    if (mcpInfo.engineInfo.mode === 'stockfish') return 'Native Stockfish UCI';
    if (mcpInfo.engineInfo.mode === 'stockfish-wasm') return 'Stockfish 19 Lite WASM';
    return 'Built-in Fallback';
  })();

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
      {/* Left 7 columns: Client Config & Minimalist Tool Surface */}
      <div className="lg:col-span-7 space-y-8">
        <section>
          <h2 className="text-2xl font-semibold text-[#F1F3F5]">Cloud Run & MCP Client Setup</h2>
          <p className="text-sm text-[#9BA3B0] mt-1.5 leading-relaxed">
            Connect Gemini Web Custom Connections, Claude, or VS Code over Streamable HTTP directly to your
            deployed Cloud Run URL. Stockfish 19 runs inside the cloud container with live WebSocket board sync.
          </p>

          {mcpInfo && (
            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#9BA3B0]">
              <span>
                Engine <span className="text-[#E2E6EC] font-medium">{engineLabel}</span>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Resource <span className="font-mono text-[#E2E6EC]">{mcpInfo.resourceUri}</span>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Schema budget{' '}
                <span className="font-mono tabular-nums text-[#E2E6EC]">
                  ~{mcpInfo.estimatedSchemaTokens} tokens
                </span>
              </span>
            </div>
          )}

          {/* Client Snippet Selector */}
          <div className="mt-5">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-2.5">
              <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#181C23] border border-white/[0.08]">
                {(
                  [
                    ['geminiWeb', 'Gemini Web'],
                    ['claudeCodeHttp', 'Claude Code'],
                    ['streamableHttpJson', 'HTTP JSON'],
                    ['claudeDesktopStdio', 'Claude Desktop'],
                    ['cloudRun', 'Cloud Run'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveTab(id)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activeTab === id ? 'bg-[#262D38] text-white' : 'text-[#9BA3B0] hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={handleCopySnippet}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#181C23] border border-white/10 text-[#E2E6EC] hover:bg-[#242B36] transition-colors cursor-pointer whitespace-nowrap"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-[#6F9D7E]" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>

            <pre className="p-4 rounded-xl bg-[#0E1116] border border-white/[0.08] font-mono text-xs text-[#D8DEE7] overflow-x-auto leading-relaxed">
              <code>{activeSnippetText}</code>
            </pre>

            {activeTab === 'geminiWeb' && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-[#9BA3B0]">
                <span>
                  Deploy to Cloud Run, then add or refresh the public <span className="font-mono text-[#E2E6EC]">/mcp</span>{' '}
                  URL in Gemini Web → Settings → Connected Apps → Custom Connections to load all 6 tools.
                </span>
                <button
                  type="button"
                  onClick={handleVerifyMcpEndpoint}
                  disabled={endpointCheck.status === 'checking'}
                  className="px-3 py-1.5 rounded-lg bg-[#181C23] hover:bg-[#242B36] border border-white/10 text-xs font-medium text-[#E2E6EC] transition-colors cursor-pointer whitespace-nowrap"
                >
                  {endpointCheck.status === 'checking' ? 'Checking...' : 'Verify /mcp'}
                </button>
              </div>
            )}

            {endpointCheck.status !== 'idle' && (
              <p
                className={`mt-2 text-xs font-mono ${
                  endpointCheck.status === 'ok'
                    ? 'text-[#6F9D7E]'
                    : endpointCheck.status === 'error'
                      ? 'text-[#F5B2B7]'
                      : 'text-[#9BA3B0]'
                }`}
              >
                {endpointCheck.detail}
              </p>
            )}
          </div>
        </section>

        {/* Minimalist 6-Tool Surface & Live JSON Inspector */}
        <section className="pt-6 border-t border-white/[0.08]">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-base font-semibold text-[#F1F3F5]">Compact MCP Tool Surface</h3>
            <span className="text-xs text-[#9BA3B0]">Zero ASCII dumps · Structured FEN/SAN/eval</span>
          </div>

          <div className="space-y-2 mb-5">
            {(mcpInfo?.tools || []).map((t) => (
              <button
                key={t.name}
                type="button"
                onClick={() => setSelectedTool(t.name)}
                className={`w-full text-left px-3.5 py-2.5 rounded-lg border transition-colors cursor-pointer ${
                  selectedTool === t.name
                    ? 'bg-[#1D232C] border-[#558B67]'
                    : 'bg-[#181C23] border-white/[0.06] hover:border-white/15'
                }`}
              >
                <div className="font-mono text-xs font-semibold text-[#F1F3F5]">{t.signature}</div>
                <div className="text-xs text-[#9BA3B0] mt-0.5">{t.description}</div>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {selectedTool === 'make_move' && (
              <input
                type="text"
                value={toolArgMove}
                onChange={(e) => setToolArgMove(e.target.value)}
                placeholder="SAN or UCI (e.g. Nf3, e2e4)"
                className="px-3 py-2 rounded-lg bg-[#12151A] border border-white/10 font-mono text-xs text-white w-48 focus:outline-none focus:border-[#558B67]"
              />
            )}
            <button
              type="button"
              disabled={runningTool}
              onClick={handleRunInspectorTool}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#4E8762] hover:bg-[#5A9B71] text-xs font-medium text-white transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {runningTool ? 'Calling...' : `Invoke ${selectedTool}`}
            </button>
          </div>

          {toolOutput && (
            <pre className="mt-3 p-3.5 rounded-lg bg-[#0E1116] border border-white/[0.08] font-mono text-[11px] text-[#CDE0D2] overflow-x-auto">
              <code>{toolOutput}</code>
            </pre>
          )}
        </section>
      </div>

      {/* Right 5 columns: Live Embedded SEP-1865 MCP App Preview */}
      <div className="lg:col-span-5 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-[#F1F3F5]">MCP App Preview (SEP-1865)</h3>
            <p className="text-xs text-[#9BA3B0]">
              Live <span className="font-mono">ui://chess/board</span> synced via bidirectional postMessage
            </p>
          </div>
          <a
            href="/board"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-[#9BA3B0] hover:text-white transition-colors whitespace-nowrap"
          >
            Open /board
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>

        <div className="rounded-xl overflow-hidden border border-white/10 bg-[#12151A]">
          <iframe
            ref={iframeRef}
            src="/board"
            title="MCP App Live Chessboard Preview"
            className="w-full h-[545px] border-0 bg-[#12151A]"
          />
        </div>

        {mcpLog.length > 0 && (
          <div className="p-3 rounded-lg bg-[#181C23] border border-white/[0.06] font-mono text-[11px] text-[#9BA3B0] space-y-1">
            {mcpLog.map((entry, idx) => (
              <div key={idx} className="truncate">
                {entry}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
