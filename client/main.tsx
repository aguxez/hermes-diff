import { createRoot } from 'react-dom/client';
import { App } from './app';
import 'react-diff-view/style/index.css';
import './styles.css';

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
