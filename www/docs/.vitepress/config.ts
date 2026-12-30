import { defineConfig } from 'vitepress';

export default defineConfig({
  title: 'Monorise',
  description:
    'Fullstack serverless data framework for DynamoDB: type-safe APIs, event-driven processors, React hooks, and Athena analytics on a single table',
  base: '/',

  head: [
    ['link', { rel: 'icon', href: '/logo.png' }],
    [
      'style',
      {},
      `@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');`,
    ],
  ],

  themeConfig: {
    logo: '/logo.png',

    nav: [
      { text: 'Guide', link: '/getting-started' },
      { text: "What's New", link: '/whats-new-v2' },
      { text: 'Agents', link: '/building-with-agents' },
      { text: 'Concepts', link: '/concepts/' },
      { text: 'React SDK', link: '/react' },
      { text: 'WebSocket', link: '/websocket' },
      { text: 'Roadmap', link: '/roadmap' },
    ],

    sidebar: [
      {
        text: 'Getting Started',
        items: [
          { text: 'Introduction', link: '/getting-started' },
          { text: 'Compared with RDS and Others', link: '/compare-databases' },
          { text: "What's New in v2", link: '/whats-new-v2' },
          { text: 'Upgrading Entity Configs', link: '/upgrade-entity-configs' },
          { text: 'Building with Agents', link: '/building-with-agents' },
          { text: 'Devtool', link: '/devtool' },
          { text: 'Deploying', link: '/deploying' },
        ],
      },
      {
        text: 'Core Concepts',
        items: [
          { text: 'Design Philosophy', link: '/concepts/' },
          { text: 'Entities', link: '/concepts/entities' },
          { text: 'Mutuals', link: '/concepts/mutuals' },
          { text: 'Tags', link: '/concepts/tags' },
          { text: 'Trees', link: '/concepts/trees' },
        ],
      },
      {
        text: 'Architecture',
        items: [
          { text: 'Overview & API', link: '/architecture' },
          { text: 'Custom Routes', link: '/custom-routes' },
          { text: 'API Keys', link: '/api-keys' },
          { text: 'Proxy', link: '/proxy' },
          { text: 'Analytics', link: '/concepts/analytics' },
        ],
      },
      {
        text: 'Best Practices',
        items: [{ text: 'Best Practices', link: '/best-practices' }],
      },
      {
        text: 'SDKs & Packages',
        items: [
          { text: 'Package Map', link: '/packages' },
          { text: 'React SDK', link: '/react' },
          { text: 'WebSocket', link: '/websocket' },
          { text: 'SST SDK', link: '/sst' },
        ],
      },
      {
        text: 'Community',
        items: [
          { text: 'FAQ', link: '/faq' },
          { text: 'Roadmap', link: '/roadmap' },
          { text: 'Contributing', link: '/contributing' },
        ],
      },
    ],

    outline: [2, 3],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/monorist/monorise' },
      { icon: 'discord', link: 'https://discord.gg/9c3ccQkvGj' },
    ],

    editLink: {
      pattern: 'https://github.com/monorist/monorise/edit/main/www/docs/:path',
      text: 'Edit this page on GitHub',
    },

    search: {
      provider: 'local',
    },

    footer: {
      message: 'Released under the MIT License.',
      copyright: 'Copyright 2024-present Monorise Contributors',
    },
  },
});
