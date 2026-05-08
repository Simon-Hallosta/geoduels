import type { ChatEmote, ChatMessage, Snapshot } from '../../../components/ui/types';
import type { SfxController } from '../../../lib/audio/sfx';
import type { RuntimeConfig } from '../../../lib/runtime-config';
import { ObservableStore } from '../../../lib/observable-store';
import { initialMatchmakingState, matchmakingReducer, type MatchmakingAction, type MatchmakingState } from '../../../lib/matchmaking';
import type { AuthSessionSnapshot } from '../../auth/session';
import type { SessionController } from '../../auth/controllers/session-controller';
import { GameplaySocketClient } from '../lib/gameplay-socket-client';
import { fetchMatchSession, startSingleplayerSession, streamQueue, type GameRuleset } from '../lib/queue-client';

type SendGameCommandOptions = {
  errorMessage?: string;
  forceReconnect?: boolean;
  silent?: boolean;
};

export type MatchState = {
  matchmaking: MatchmakingState;
  connected: boolean;
  snapshot: Snapshot | null;
  activeMatchId: string;
  sourceLobbyId: string;
  sourceLobbyInviteCode: string;
  queueError: string;
  connectionIssue: string;
  onlinePlayers: number;
  chatMessages: ChatMessage[];
};

const initialState: MatchState = {
  matchmaking: initialMatchmakingState,
  connected: false,
  snapshot: null,
  activeMatchId: '',
  sourceLobbyId: '',
  sourceLobbyInviteCode: '',
  queueError: '',
  connectionIssue: '',
  onlinePlayers: 0,
  chatMessages: []
};

function canUseLocalDevFallback(config: RuntimeConfig) {
  if (config.appVersion !== 'dev') return false;
  try {
    const apiURL = new URL(config.apiURL);
    return apiURL.hostname === 'localhost' || apiURL.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

function buildLocalDevSingleplayerSnapshot(session: AuthSessionSnapshot): Snapshot {
  const now = Date.now();
  const matchId = `local-dev-${now}`;
  const userId = session.userId || 'local-dev-player';

  return {
    matchId,
    mode: 'singleplayer',
    config: {
      ruleset: 'moving',
      mapKey: 'a-source-world',
      roundTimerMode: 'fixed',
      roundTimeLimitMs: 120_000
    },
    unranked: true,
    state: 'live',
    phase: 'live',
    roundPhase: 'round_live',
    phaseStartedAt: now,
    phaseEndsAt: now + 120_000,
    roundMsLeft: 120_000,
    currentRound: {
      roundId: 'local-dev-round-1',
      roundNumber: 1,
      timerStarted: true,
      location: {
        panoId: '',
        heading: 0,
        pitch: 0
      }
    },
    players: {
      [userId]: {
        userId,
        displayName: 'Local Dev',
        mmr: 500,
        hp: 0,
        totalScore: 0,
        finalized: false,
        disconnected: false
      }
    },
    self: {
      userId
    },
    eventSequence: 1,
    serverUnixMs: now,
    graceWindowSec: 0
  };
}

export class MatchController extends ObservableStore<MatchState> {
  private readonly config: RuntimeConfig;
  private state: MatchState = initialState;
  private readonly sessionController: SessionController;
  private readonly sfxController?: SfxController;
  private readonly socketClient: GameplaySocketClient;
  private autoRecoverEnabled = true;
  private activeSession: AuthSessionSnapshot | null = null;
  private recoverInFlight = false;
  private recoverRequestId = 0;
  private recoverAbort: AbortController | null = null;
  private queueAbort: AbortController | null = null;
  private lastSocketOpenedAt = 0;
  private lastServerSeenAt = 0;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private started = false;

  constructor(params: { config: RuntimeConfig; sessionController: SessionController; sfxController?: SfxController }) {
    super();
    this.config = params.config;
    this.sessionController = params.sessionController;
    this.sfxController = params.sfxController;
    this.socketClient = new GameplaySocketClient(this.config, {
      onOpen: () => {
        this.lastSocketOpenedAt = Date.now();
        this.patchState({ connected: false, connectionIssue: '' });
        this.dispatchMatchmaking({ type: 'game_connected' });
        this.sendGameCommand('ping', {}, { forceReconnect: true, silent: true });
      },
      onClose: ({ expected }) => {
        this.patchState({ connected: false });
        if (expected) {
          return;
        }
        if (this.state.snapshot) {
          this.patchState({ connectionIssue: this.config.gameConnectionErrorMessage });
          this.dispatchMatchmaking({ type: 'ws_closed' });
          const currentSession = this.activeSession;
          if (currentSession) {
            void this.startRecover(currentSession);
          }
        }
      },
      onError: () => {
        this.markConnectionUnhealthy(this.config.gameConnectionErrorMessage);
      },
      onActivity: () => {
        this.noteServerActivity();
      },
      onSnapshot: (snapshot) => {
        if (this.state.snapshot?.matchId === snapshot.matchId && snapshot.eventSequence < this.state.snapshot.eventSequence) {
          return;
        }
        this.noteServerActivity();
        this.patchState({
          activeMatchId: snapshot.matchId || this.state.activeMatchId,
          snapshot,
          chatMessages: this.state.snapshot?.matchId === snapshot.matchId ? this.state.chatMessages : []
        });
      },
      onChatMessage: (message) => {
        this.noteServerActivity();
        if (message.matchId && this.state.activeMatchId && message.matchId !== this.state.activeMatchId) return;
        this.patchState({
          chatMessages: [...this.state.chatMessages.filter((item) => item.id !== message.id), message].slice(-60)
        });
        this.playChatSfx();
      },
      onAckError: (message) => {
        this.patchState({ queueError: message });
      },
      onProtocolError: () => {
        this.markConnectionUnhealthy(this.config.gameConnectionErrorMessage, true);
      }
    });
  }

  start() {
    if (this.started || typeof window === 'undefined') return;
    this.destroyed = false;
    this.started = true;
    this.startHeartbeat();
  }

  destroy() {
    this.destroyed = true;
    this.started = false;
    this.recoverAbort?.abort();
    this.clearRecoverTracking();
    this.queueAbort?.abort();
    this.socketClient.close();
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = null;
  }

  getState() {
    return this.state;
  }

  setAutoRecoverEnabled = (enabled: boolean) => {
    this.autoRecoverEnabled = enabled;
    if (!enabled) {
      this.recoverAbort?.abort();
      this.clearRecoverTracking();
    }
  };

  private patchState(patch: Partial<MatchState>) {
    this.state = { ...this.state, ...patch };
    if (!this.destroyed) {
      this.emit();
    }
  }

  private clearRecoverTracking() {
    this.recoverInFlight = false;
    this.recoverAbort = null;
    if (this.state.matchmaking.activeRecoverRequestID === null) return;
    this.state = {
      ...this.state,
      matchmaking: {
        ...this.state.matchmaking,
        activeRecoverRequestID: null
      }
    };
    if (!this.destroyed) {
      this.emit();
    }
  }

  private dispatchMatchmaking(action: MatchmakingAction) {
    this.patchState({ matchmaking: matchmakingReducer(this.state.matchmaking, action) });
  }

  private startHeartbeat() {
    this.heartbeatInterval = setInterval(() => {
      if (!this.socketClient.isOpen()) return;
      const now = Date.now();
      const lastSeen = Math.max(this.lastSocketOpenedAt, this.lastServerSeenAt);
      if (lastSeen > 0 && now - lastSeen > this.config.socketStaleAfterMs) {
        this.markConnectionUnhealthy(this.config.connectionErrorMessage, true);
        return;
      }
      this.sendGameCommand('ping', { userId: this.activeSession?.userId || '' }, { forceReconnect: true, silent: true });
    }, this.config.socketHeartbeatIntervalMs);
  }

  private noteServerActivity() {
    this.lastServerSeenAt = Date.now();
    const nextQueueError = this.state.queueError === this.config.connectionErrorMessage ? '' : this.state.queueError;
    if (this.state.connected && !this.state.connectionIssue && this.state.queueError === nextQueueError) {
      return;
    }
    this.patchState({
      connected: true,
      connectionIssue: '',
      queueError: nextQueueError
    });
  }

  private markConnectionUnhealthy(message = this.config.connectionErrorMessage, forceReconnect = false) {
    const next: Partial<MatchState> = {
      connected: false,
      connectionIssue: message
    };
    if (this.state.matchmaking.status === 'queueing') {
      next.queueError = message;
    }
    this.patchState(next);
    if (!forceReconnect) return;
    if (!this.socketClient.isOpenOrConnecting()) return;
    this.socketClient.close();
  }

  resetConnectionState = () => {
    this.recoverAbort?.abort();
    this.clearRecoverTracking();
    this.queueAbort?.abort();
    this.socketClient.close();
    this.activeSession = null;
    this.lastSocketOpenedAt = 0;
    this.lastServerSeenAt = 0;
    this.patchState({
      ...this.state,
      connected: false,
      snapshot: null,
      activeMatchId: '',
      sourceLobbyId: '',
      sourceLobbyInviteCode: '',
      queueError: '',
      connectionIssue: '',
      chatMessages: []
    });
  };

  setConnectionIssue = (value: string) => {
    this.patchState({ connectionIssue: value });
  };

  private async startRecover(session: AuthSessionSnapshot) {
    if (!session.userId || !session.accessToken || session.onboardingRequired) return;
    if (this.recoverInFlight || this.state.matchmaking.activeRecoverRequestID !== null) return;

    const requestID = ++this.recoverRequestId;
    const intentVersionAtStart = this.state.matchmaking.intentVersion;
    const controller = new AbortController();

    this.recoverInFlight = true;
    this.recoverAbort = controller;
    this.dispatchMatchmaking({ type: 'recover_started', requestID });

    try {
      const ensuredSession = await this.sessionController.ensureFreshSession();
      if (!ensuredSession) {
        this.dispatchMatchmaking({ type: 'recover_failed', requestID });
        this.sessionController.clearAuthSession('Session expired. Please sign in again.');
        return;
      }
      const targetMatchID = this.state.activeMatchId || this.state.snapshot?.matchId || '';
      if (!targetMatchID) {
        this.dispatchMatchmaking({ type: 'recover_failed', requestID });
        return;
      }
      const resolved = await fetchMatchSession(this.config, ensuredSession.accessToken, targetMatchID, controller.signal);
      if (resolved.status === 'live_connectable') {
        const recoveredSession = this.sessionController.getSessionSnapshot();
        if (!recoveredSession) {
          this.dispatchMatchmaking({ type: 'recover_failed', requestID });
          return;
        }
        this.dispatchMatchmaking({
          type: 'recover_resolved',
          requestID,
          intentVersionAtStart,
          outcome: 'matched',
          hasSnapshot: !!this.state.snapshot
        });
        this.connectToAssignedGame(recoveredSession, resolved.node, resolved.wsPath, resolved.ticket, resolved.matchId, {
          sourceLobbyId: resolved.sourceLobbyId,
          sourceLobbyInviteCode: resolved.sourceLobbyInviteCode
        });
        return;
      }
      if (resolved.status === 'history') {
        this.patchState({
          snapshot: resolved.snapshot,
          activeMatchId: resolved.matchId,
          connectionIssue: ''
        });
        this.dispatchMatchmaking({
          type: 'recover_resolved',
          requestID,
          intentVersionAtStart,
          outcome: 'ready',
          hasSnapshot: true
        });
        return;
      }
      if (resolved.status === 'replaced') {
        this.patchState({
          snapshot: null,
          connectionIssue: 'This match was replaced by another session.'
        });
      } else {
        this.patchState({
          snapshot: null,
          connectionIssue: 'Match unavailable.'
        });
      }
      this.dispatchMatchmaking({
        type: 'recover_resolved',
        requestID,
        intentVersionAtStart,
        outcome: 'abandoned',
        hasSnapshot: false
      });
      return;
    } catch (error: any) {
      this.dispatchMatchmaking({ type: 'recover_failed', requestID });
    } finally {
      if (this.recoverAbort === controller) {
        this.recoverInFlight = false;
        this.recoverAbort = null;
      }
    }
  }

  private connectToAssignedGame(
    session: AuthSessionSnapshot,
    node: string,
    wsPath: string,
    ticket: string,
    matchId?: string,
    source?: { sourceLobbyId?: string; sourceLobbyInviteCode?: string }
  ) {
    if (!session.userId || !session.accessToken) return;
    this.activeSession = session;
    this.patchState({
      activeMatchId: matchId || this.state.activeMatchId,
      sourceLobbyId: source?.sourceLobbyId || '',
      sourceLobbyInviteCode: source?.sourceLobbyInviteCode || ''
    });
    this.socketClient.connect(session, node, wsPath, ticket);
  }

  resumeResolvedMatch = async (
    assignment: { matchId: string; node: string; wsPath: string; ticket: string; sourceLobbyId?: string; sourceLobbyInviteCode?: string },
    options?: { playMatchFoundSfx?: boolean }
  ) => {
    const session = this.sessionController.getSessionSnapshot() || (await this.sessionController.ensureFreshSession());
    if (!session || !assignment.node || !assignment.ticket) {
      return false;
    }
    this.patchState({ queueError: '', connectionIssue: '' });
    this.dispatchMatchmaking({ type: 'set_status', status: 'matched_connecting' });
    if (options?.playMatchFoundSfx) {
      this.playMatchFoundSfx();
    }
    this.connectToAssignedGame(session, assignment.node, assignment.wsPath, assignment.ticket, assignment.matchId, {
      sourceLobbyId: assignment.sourceLobbyId,
      sourceLobbyInviteCode: assignment.sourceLobbyInviteCode
    });
    return true;
  };

  joinQueue = (rulesets: GameRuleset[] = ['moving']) => {
    this.recoverAbort?.abort();
    this.queueAbort?.abort();
    this.patchState({ queueError: '' });
    const controller = new AbortController();
    this.queueAbort = controller;

    void (async () => {
      try {
        const session = await this.sessionController.getPlayableSession();
        if (!session) {
          this.patchState({ queueError: 'Unable to create session' });
          this.dispatchMatchmaking({ type: 'queue_error' });
          return;
        }
        this.dispatchMatchmaking({ type: 'join_requested', startedAt: Date.now() });
        await streamQueue(this.config, session, controller.signal, rulesets, (event) => {
          if (event.type === 'queue_status') {
            this.dispatchMatchmaking({ type: 'queue_status', status: event.status, queuedAt: event.queuedAt });
            return;
          }
          if (event.type === 'match_assigned') {
            this.dispatchMatchmaking({ type: 'match_found' });
            this.queueAbort = null;
            this.patchState({ queueError: '' });
            this.playMatchFoundSfx();
            if (event.node && event.ticket) {
              this.connectToAssignedGame(session, event.node, event.wsPath, event.ticket, event.matchId, {
                sourceLobbyId: event.sourceLobbyId,
                sourceLobbyInviteCode: event.sourceLobbyInviteCode
              });
            }
            return;
          }
          throw new Error(event.message);
        });
      } catch (error: any) {
        if (error?.name === 'AbortError') {
          return;
        }
        this.patchState({ queueError: error?.message || 'Queue failed' });
        this.dispatchMatchmaking({ type: 'queue_error' });
      } finally {
        if (this.queueAbort === controller) {
          this.queueAbort = null;
        }
      }
    })();
  };

  startSingleplayer = async () => {
    this.recoverAbort?.abort();
    this.queueAbort?.abort();
    this.patchState({ queueError: '', connectionIssue: '' });
    const controller = new AbortController();
    this.queueAbort = controller;

    try {
      const session = await this.sessionController.getPlayableSession();
      if (!session) {
        this.patchState({ queueError: 'Unable to create session' });
        this.dispatchMatchmaking({ type: 'queue_error' });
        return '';
      }
      this.dispatchMatchmaking({ type: 'set_status', status: 'matched_connecting' });
      let assignment: { matchId: string; mode?: string; ticket: string; node: string; wsPath: string };
      try {
        assignment = await startSingleplayerSession(this.config, session.accessToken, controller.signal);
      } catch (error) {
        if (!canUseLocalDevFallback(this.config)) {
          throw error;
        }
        const snapshot = buildLocalDevSingleplayerSnapshot(session);
        this.activeSession = session;
        this.patchState({
          connected: true,
          snapshot,
          activeMatchId: snapshot.matchId,
          queueError: '',
          connectionIssue: ''
        });
        this.dispatchMatchmaking({ type: 'game_connected' });
        return snapshot.matchId;
      }
      if (!assignment.node || !assignment.ticket) {
        throw new Error('Singleplayer unavailable');
      }
      if (this.queueAbort !== controller) {
        return '';
      }
      this.connectToAssignedGame(session, assignment.node, assignment.wsPath, assignment.ticket, assignment.matchId);
      return assignment.matchId;
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        return '';
      }
      this.patchState({ queueError: error?.message || 'Singleplayer unavailable' });
      this.dispatchMatchmaking({ type: 'set_status', status: 'ready' });
      return '';
    } finally {
      if (this.queueAbort === controller) {
        this.queueAbort = null;
      }
    }
  };

  cancelQueue = () => {
    if (!this.sessionController.getSessionSnapshot()) return;
    this.recoverAbort?.abort();
    this.queueAbort?.abort();
    this.dispatchMatchmaking({ type: 'leave_requested' });
    this.patchState({ queueError: '' });
  };

  setStatus = (status: MatchmakingState['status']) => {
    this.dispatchMatchmaking({ type: 'set_status', status });
  };

  private playMatchFoundSfx() {
    this.sfxController?.play('duel-game-start');
  }

  private playChatSfx() {
    this.sfxController?.play('chat');
  }

  sendChatMessage = (body: string) => {
    const trimmed = body.trim();
    if (!trimmed) return false;
    return this.sendGameCommand('chat.send', { body: trimmed }, { errorMessage: this.config.gameConnectionErrorMessage });
  };

  sendChatEmote = (emote: ChatEmote) => {
    return this.sendGameCommand('chat.emote', { emote }, { errorMessage: this.config.gameConnectionErrorMessage });
  };

  sendGameCommand = (type: string, payload: Record<string, unknown>, options?: SendGameCommandOptions) => {
    if (!this.socketClient.isOpen() && this.state.snapshot?.matchId.startsWith('local-dev-')) {
      if (type === 'guess.place') {
        const lat = typeof payload.lat === 'number' ? payload.lat : undefined;
        const lng = typeof payload.lng === 'number' ? payload.lng : undefined;
        const userId = typeof payload.userId === 'string' ? payload.userId : this.state.snapshot.self?.userId || '';
        if (typeof lat === 'number' && typeof lng === 'number' && userId) {
          this.patchState({
            snapshot: {
              ...this.state.snapshot,
              self: {
                userId,
                currentGuess: { lat, lng }
              },
              eventSequence: this.state.snapshot.eventSequence + 1,
              serverUnixMs: Date.now()
            }
          });
        }
        return true;
      }
      if (type === 'guess.finalize') {
        const userId = typeof payload.userId === 'string' ? payload.userId : this.state.snapshot.self?.userId || '';
        if (userId && this.state.snapshot.players[userId]) {
          this.patchState({
            snapshot: {
              ...this.state.snapshot,
              players: {
                ...this.state.snapshot.players,
                [userId]: {
                  ...this.state.snapshot.players[userId],
                  finalized: true
                }
              },
              eventSequence: this.state.snapshot.eventSequence + 1,
              serverUnixMs: Date.now()
            }
          });
        }
        return true;
      }
      if (type === 'session.leave_match') {
        return true;
      }
    }
    if (!this.socketClient.isOpen()) {
      if (!options?.silent) {
        this.markConnectionUnhealthy(options?.errorMessage ?? this.config.connectionErrorMessage, !!options?.forceReconnect);
      }
      return false;
    }
    const cmd = {
      commandId: `${this.activeSession?.userId || this.sessionController.getSessionSnapshot()?.userId || 'anon'}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      type,
      payload,
      sentAt: Date.now()
    };
    try {
      return this.socketClient.send(cmd);
    } catch {
      if (!options?.silent) {
        this.markConnectionUnhealthy(options?.errorMessage ?? this.config.connectionErrorMessage, !!options?.forceReconnect);
      }
      return false;
    }
  };
}
