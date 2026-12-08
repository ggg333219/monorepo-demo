const path = require('path');
const TypescriptAliasPlugin = require('./plugins/tsconfig-alias-plugin');

module.exports = {
  context: __dirname,
  mode: 'development',
  entry: './src/index.ts',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'bundle.js',
  },
  resolve: {
    extensions: ['.ts', '.js'],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        use: 'ts-loader',
        include: [path.resolve(__dirname, 'src')],
      },
    ],
  },
  plugins: [
    new TypescriptAliasPlugin({ packages: ['sdk'] }),
  ],
};
