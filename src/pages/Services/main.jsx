import React from 'react';
import ReactDOM from 'react-dom/client';
import Services from './Services';

const root = document.getElementById('services-hero-root');
if (root) ReactDOM.createRoot(root).render(<React.StrictMode><Services /></React.StrictMode>);
