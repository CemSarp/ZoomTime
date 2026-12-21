import { readBoundedFile, writeAtomicFile } from './atomic-store.ts';
import { decodePreferences, type Preferences } from './preferences.ts';
import { decodeBounds, type SavedBounds } from './window-state.ts';

export function readSettings(file: string): {
  bounds: SavedBounds;
  preferences: Preferences;
  error: boolean;
} {
  try {
    const value = JSON.parse(readBoundedFile(file, 16_384).toString('utf8'));
    return {
      bounds: decodeBounds(value),
      preferences: decodePreferences(value?.preferences),
      error: false,
    };
  } catch (error) {
    return {
      bounds: decodeBounds(null),
      preferences: decodePreferences(null),
      error: (error as NodeJS.ErrnoException).code !== 'ENOENT',
    };
  }
}

export function writeSettings(
  file: string,
  bounds: SavedBounds,
  preferences: Preferences = decodePreferences(null),
): boolean {
  try {
    writeAtomicFile(
      file,
      JSON.stringify({
        ...decodeBounds(bounds),
        preferences: decodePreferences(preferences),
      }),
    );
    return true;
  } catch {
    return false;
  }
}
