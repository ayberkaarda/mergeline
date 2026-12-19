import { setTheme, useTheme } from '../theme';
import { Button } from '../ui';

/** Switches between the dark and light themes; the choice is kept in this browser. */
export function ThemeToggle() {
  const theme = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      icon={theme === 'dark' ? 'sun' : 'moon'}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => setTheme(next)}
    />
  );
}
