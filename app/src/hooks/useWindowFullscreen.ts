import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** Whether the main window is in full screen (macOS hides the traffic lights then), kept current as it resizes. */
export function useWindowFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const sync = async () => {
      try {
        const win = getCurrentWindow();
        const update = async () => {
          const value = Boolean(await win.isFullscreen());
          if (active) setFullscreen(value);
        };
        await update();
        const stop = await win.onResized(() => void update());
        if (active) unlisten = stop;
        else stop?.();
      } catch {
        // Not in the app's window (tests, a plain browser): never full screen
      }
    };
    void sync();
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);
  return fullscreen;
}
