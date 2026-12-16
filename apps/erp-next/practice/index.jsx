import { createRoot } from 'react-dom/client';
import { PracticeUI } from './ui';
import { start, onReset, onExit } from './bridge';

start(() => {
  createRoot(document.getElementById('app')).render(<PracticeUI onReset={onReset} onExit={onExit} />);
});
