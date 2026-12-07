import { Component } from '@angular/core';

import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AssetClassSwitcherComponent } from '../../../shared/components/asset-class-switcher/asset-class-switcher.component';

@Component({
    selector: 'app-journal-layout',
    standalone: true,
    imports: [RouterOutlet, RouterLink, RouterLinkActive, AssetClassSwitcherComponent],
    templateUrl: './journal-layout.component.html',
    styleUrl: './journal-layout.component.scss'
})
export class JournalLayoutComponent { }
