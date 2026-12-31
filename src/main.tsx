import React from 'react';
import ReactDOM from 'react-dom/client';
import { ThemeProvider, Toaster, TooltipProvider, useTheme } from '@b1uegrey/ui';
import App from './App';
import './index.css';

const ThemedToaster: React.FC = () => {
  const { resolvedTheme } = useTheme();
  return <Toaster theme={resolvedTheme} position="top-right" />;
};

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider defaultTheme="dark" storageKey="b1uegrey_edgenet_theme">
      <TooltipProvider delayDuration={180}>
        <App />
        <ThemedToaster />
      </TooltipProvider>
    </ThemeProvider>
  </React.StrictMode>
);
