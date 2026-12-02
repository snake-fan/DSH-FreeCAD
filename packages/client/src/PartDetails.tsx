import type { PartDesignInspection } from '../../contracts/src/index.js';
import { CadIcon } from '../../viewer/src/ui.js';

const number = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 9, useGrouping: false });
const featureNames: Record<string, string> = {
  'PartDesign::Pad': '拉伸',
  'PartDesign::Pocket': '切除',
  'PartDesign::Fillet': '圆角',
  'PartDesign::Chamfer': '倒角',
  'Sketcher::SketchObject': '草图',
};

/** Read-only inspection of the card's immutable version, never the current model pointer. */
export function PartDetails({ design }: { design: PartDesignInspection }) {
  return <details className="fc-part-details">
    <summary>
      <span className="fc-part-details-title"><CadIcon name="drawing" size={15} />尺寸与特征</span>
      <span className="fc-part-details-count">{design.parameters.length} 个参数 · {design.bodies.length} 个实体</span>
      <CadIcon name="chevron" size={14} />
    </summary>
    <div className="fc-part-details-content">
      <dl className="fc-parameter-grid" aria-label="此版本的尺寸参数">
        {design.parameters.map(parameter => <div key={`${parameter.objectId}:${parameter.name}`}>
          <dt>{parameter.name}</dt>
          <dd>{number.format(parameter.value)} <span>{parameter.unit}</span></dd>
        </div>)}
      </dl>
      <div className="fc-feature-bodies" aria-label="此版本的建模特征">
        {design.bodies.map(body => <div className="fc-feature-body" key={body.objectId}>
          <div className="fc-feature-heading"><CadIcon name="cube" size={14} /><strong>{body.label || body.objectId}</strong><span>{body.features.length} 个特征</span></div>
          <ol>
            {body.features.map(feature => <li key={feature.objectId}>
              <span className="fc-feature-kind">{featureNames[feature.typeId] ?? '特征'}</span>
              <span>{feature.label || feature.objectId}</span>
            </li>)}
          </ol>
        </div>)}
      </div>
      <p className="fc-part-details-hint">在对话中说明要修改的参数；修改后会生成新版本。</p>
    </div>
  </details>;
}
