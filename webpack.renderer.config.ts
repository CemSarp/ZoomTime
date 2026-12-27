import type { Configuration } from 'webpack';

import { rules } from './webpack.rules';
import { plugins } from './webpack.plugins';

export const rendererConfig = (_env: unknown, argv: { mode?: string } = {}): Configuration => ({
  devtool: argv.mode === 'production' ? false : 'source-map',
  output: { publicPath: '../' },
  module: {
    rules: [
      ...rules,
      {
        test: /\.css$/,
        type: 'asset/resource',
        generator: {
          filename: (pathData: { filename?: string }) =>
            pathData.filename?.endsWith('incoming-widget.css')
              ? 'incoming_widget/index.css'
              : 'main_window/index.css',
        },
      },
      {
        test: /\.worklet\.js$/,
        type: 'asset/resource',
        generator: {
          filename: 'main_window/pcm-worklet.js',
        },
      },
    ],
  },
  plugins,
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css'],
  },
});
