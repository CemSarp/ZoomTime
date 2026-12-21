import { Component, type ComponentChildren } from 'preact';

// Renders children once and prevents Preact from diffing over imperatively owned DOM nodes.
export class ImperativeHost extends Component<{ children: ComponentChildren }> {
  shouldComponentUpdate(): boolean {
    return false;
  }
  render() {
    return this.props.children;
  }
}
