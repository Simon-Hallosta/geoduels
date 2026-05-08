import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MinimapPanel from '../MinimapPanel';

function mockMatchMedia(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
}

function mockLocalStorage() {
  const store = new Map<string, string>();
  const localStorageMock = {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(() => {
      store.clear();
    })
  };

  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: localStorageMock
  });

  return localStorageMock;
}

function renderPanel(onFinalize = vi.fn()) {
  return render(
    <MinimapPanel onFinalize={onFinalize} canFinalizeGuess guessSubmitted={false}>
      <div>Map</div>
    </MinimapPanel>
  );
}

describe('MinimapPanel', () => {
  beforeEach(() => {
    mockLocalStorage();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows desktop-only controls for changing map size presets', () => {
    mockMatchMedia(true);

    renderPanel();

    expect(screen.getByRole('button', { name: 'Decrease map size. Map size 1 of 4' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Increase map size. Map size 1 of 4' })).toBeInTheDocument();
  });

  it('hides the map size control on mobile', () => {
    mockMatchMedia(false);

    renderPanel();

    expect(screen.queryByRole('button', { name: /map size/i })).not.toBeInTheDocument();
  });

  it('persists increased desktop map size presets', () => {
    mockMatchMedia(true);

    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Increase map size. Map size 1 of 4' }));

    expect(screen.getByRole('button', { name: 'Increase map size. Map size 2 of 4' })).toBeInTheDocument();
    expect(window.localStorage.getItem('geoduels.minimapSizePreset')).toBe('1');
  });

  it('persists decreased desktop map size presets', () => {
    mockMatchMedia(true);
    window.localStorage.setItem('geoduels.minimapSizePreset', '2');

    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Decrease map size. Map size 3 of 4' }));

    expect(screen.getByRole('button', { name: 'Decrease map size. Map size 2 of 4' })).toBeInTheDocument();
    expect(window.localStorage.getItem('geoduels.minimapSizePreset')).toBe('1');
  });

  it('disables map size controls at the minimum and maximum presets', () => {
    mockMatchMedia(true);

    const { unmount } = renderPanel();
    expect(screen.getByRole('button', { name: 'Decrease map size. Map size 1 of 4' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Increase map size. Map size 1 of 4' })).not.toBeDisabled();

    unmount();
    mockLocalStorage();
    mockMatchMedia(true);
    window.localStorage.setItem('geoduels.minimapSizePreset', '3');
    renderPanel();

    expect(screen.getByRole('button', { name: 'Decrease map size. Map size 4 of 4' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Increase map size. Map size 4 of 4' })).toBeDisabled();
  });

  it('falls back to the default preset when storage is invalid', () => {
    mockMatchMedia(true);
    window.localStorage.setItem('geoduels.minimapSizePreset', '99');

    renderPanel();

    expect(screen.getByRole('button', { name: 'Increase map size. Map size 1 of 4' })).toBeInTheDocument();
  });

  it('uses the selected preset only while the desktop map is expanded', () => {
    mockMatchMedia(true);
    window.localStorage.setItem('geoduels.minimapSizePreset', '3');

    renderPanel();
    const panel = screen.getByTestId('minimap-panel');
    expect(panel).not.toHaveStyle({ width: 'min(70vw, calc(100vw - 7rem))' });

    fireEvent.mouseEnter(panel);

    expect(panel).toHaveStyle({
      width: 'min(70vw, calc(100vw - 7rem))',
      height: 'min(80vh, calc(100vh - 7rem))'
    });
  });

  it('does not bubble size control clicks to surrounding handlers', () => {
    mockMatchMedia(true);
    const onParentClick = vi.fn();

    render(
      <div onClick={onParentClick}>
        <MinimapPanel onFinalize={vi.fn()} canFinalizeGuess guessSubmitted={false}>
          <div>Map</div>
        </MinimapPanel>
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Increase map size. Map size 1 of 4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decrease map size. Map size 2 of 4' }));

    expect(onParentClick).not.toHaveBeenCalled();
  });
});
