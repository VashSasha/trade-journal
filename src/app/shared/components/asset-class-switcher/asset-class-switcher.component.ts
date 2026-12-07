import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { injectAssetClassFilter } from '../../../core/utils/asset-class-filter';

@Component({
    selector: 'app-asset-class-switcher',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    imports: [RouterLink],
    template: `
        <nav class="asset-switcher" aria-label="Asset class">
            @for (choice of choices; track choice.value) {
                <a class="asset-switcher__link" [attr.aria-current]="assetClass() === choice.value ? 'true' : null"
                    [routerLink]="[]" queryParamsHandling="merge"
                    [queryParams]="{ asset: choice.value === 'all' ? null : choice.value, optionsAccount: null }">{{ choice.label }}</a>
            }
        </nav>
    `,
    styleUrl: './asset-class-switcher.component.scss',
})
export class AssetClassSwitcherComponent {
    readonly assetClass = injectAssetClassFilter();
    readonly choices = [
        { label: 'All', value: 'all' }, { label: 'Futures', value: 'futures' }, { label: 'Options', value: 'options' },
    ] as const;
}
